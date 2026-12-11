// Cunea Crib Tap Button — CNP v0.1 Deep-Sleep Reference Firmware
// Target: ESP32-C3 SuperMini (Arduino-ESP32 3.x) + Momentary Tactile Switch + LiPo
//
// Zero external libraries required: uses only Arduino-ESP32 core libraries.
//
// Gestures:
//   Single Tap      (< 650 ms)    -> Pause alerts 15m + Log parent check-in (1 gentle blink)
//   Double Tap      (2x < 650 ms) -> Toggle Brown Noise soothing curtain    (2 quick blinks)
//   Long Press      (2 s - 7.9 s) -> Quiet partner shift escalation         (3 slow pulses)
//   Very Long Press (>= 8 s)      -> CNP v0.1 node claim / pairing mode     (strobe + solid)

#include <Arduino.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <NetworkClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <WiFi.h>
#include <driver/gpio.h>
#include <esp_sleep.h>
#include <esp_timer.h>
#include <string.h>
#include <time.h>

namespace {

// -----------------------------------------------------------------------------
// Commissioning defaults (populate in a private local copy; never commit secrets)
// -----------------------------------------------------------------------------
constexpr char kNodeId[] = "tap-crib-01";
constexpr char kNodeName[] = "Cunea Crib Tap Button";
constexpr char kNodeRoom[] = "Nursery";
constexpr char kFirmwareVersion[] = "cunea-tap-0.1.0";
constexpr char kWifiSsid[] = "";
constexpr char kWifiPassword[] = "";
constexpr char kDefaultHubOrigin[] = "http://cunea.example:4310";  // Cached via mDNS in NVS
constexpr char kHubCaPem[] = "";                                   // Required when using https://
constexpr char kNtpServer[] = "";                                  // Local NTP for TLS verification
constexpr char kPairCode[] = "";                                   // 6-digit Hub pairing code
constexpr char kPairSecret[] = "";                                 // Optional 43-char pairing secret
constexpr bool kAllowPlaintextHttp = true;                         // Local LAN maker profile

// -----------------------------------------------------------------------------
// ESP32-C3 SuperMini Pinout & Deep-Sleep Configuration
// -----------------------------------------------------------------------------
#if CONFIG_IDF_TARGET_ESP32C3
// Use GPIO3 (RTC GPIO) for battery builds so deep-sleep GPIO wakeup works reliably.
// For solderless USB bench testing with the onboard BOOT button, set kButtonPin = 9
// and kEnableDeepSleep = false (GPIO9 is not an RTC wakeup pin on ESP32-C3).
constexpr int kButtonPin = 3;
constexpr int kLedPin = 8;               // Onboard blue LED on ESP32-C3 SuperMini
constexpr bool kLedActiveLow = true;     // Set false if wiring an external active-high LED
constexpr int kBatteryAdcPin = -1;       // Set to 0 if using a 100k/100k VBAT divider on GPIO0
constexpr bool kEnableDeepSleep = true;  // Automatically guarded to RTC GPIOs 0..5
#else
#error "Select an ESP32-C3 board (for example ESP32C3 Dev Module)."
#endif

// -----------------------------------------------------------------------------
// Timing & Protocol Constants
// -----------------------------------------------------------------------------
constexpr uint16_t kDefaultHubPort = 4310;
constexpr size_t kTokenLength = 43;
constexpr time_t kEarliestClock = 1704067200;  // 2024-01-01 UTC

constexpr uint32_t kDebounceMs = 25;
constexpr uint32_t kShortPressMaxMs = 650;
constexpr uint32_t kDoubleTapGapMs = 400;
constexpr uint32_t kLongPressMs = 2000;
constexpr uint32_t kVeryLongPressMs = 8000;
constexpr uint32_t kWakeBootCompensationMs = 220;  // Cold-boot time before setup() reads GPIO
constexpr uint32_t kWifiConnectTimeoutMs = 9000;
constexpr uint32_t kIdleBeforeSleepMs = 4500;      // Stay awake briefly for follow-up gestures
constexpr uint32_t kSootheDurationSec = 60;

enum class Gesture : uint8_t {
  kNone = 0,
  kSingleTap,
  kDoubleTap,
  kLongPress,
  kVeryLongPress,
};

// Persisted in RTC memory across ESP32-C3 deep-sleep cycles.
RTC_DATA_ATTR bool rtcSootheActive = false;
RTC_DATA_ATTR uint32_t rtcBootCount = 0;

Preferences preferences;
String hubOrigin;
String nodeUuid;
String authToken;
bool storageReady = false;
bool useTls = false;
bool originValid = false;
uint64_t lastActivityAtMs = 0;

// -----------------------------------------------------------------------------
// Helpers & LED Feedback
// -----------------------------------------------------------------------------
uint64_t uptimeMs() {
  return static_cast<uint64_t>(esp_timer_get_time()) / 1000;
}

bool isLowerAlnum(char c) {
  return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

bool validNodeId() {
  const size_t len = strlen(kNodeId);
  if (len == 0 || len > 48 || !isLowerAlnum(kNodeId[0]) || !isLowerAlnum(kNodeId[len - 1])) {
    return false;
  }
  for (size_t i = 0; i < len; ++i) {
    if (!isLowerAlnum(kNodeId[i]) && kNodeId[i] != '-') {
      return false;
    }
  }
  return true;
}

bool isToken(const String &value) {
  if (value.length() != kTokenLength) {
    return false;
  }
  for (size_t i = 0; i < kTokenLength; ++i) {
    const char c = value[i];
    if (!isLowerAlnum(c) && !(c >= 'A' && c <= 'Z') && c != '_' && c != '-') {
      return false;
    }
  }
  return true;
}

bool isRtcWakePin(int pin) {
  return pin >= 0 && pin <= 5;
}

bool buttonPressed() {
  return digitalRead(kButtonPin) == LOW;
}

void setLed(bool on) {
  if (kLedPin < 0) {
    return;
  }
  digitalWrite(kLedPin, (on != kLedActiveLow) ? HIGH : LOW);
}

void blinkLed(uint8_t count, uint16_t onMs, uint16_t offMs) {
  for (uint8_t i = 0; i < count; ++i) {
    setLed(true);
    delay(onMs);
    setLed(false);
    if (i + 1 < count) {
      delay(offMs);
    }
  }
}

void blinkError() {
  blinkLed(5, 60, 60);
}

int readBatteryPercent() {
  if (kBatteryAdcPin < 0) {
    return -1;
  }
  // Assumes a 100k/100k resistor divider (factor 2.0) on a single-cell LiPo (3.30V..4.20V).
  const uint32_t mv = analogReadMilliVolts(kBatteryAdcPin) * 2;
  if (mv < 2500) {
    return -1;
  }
  const int pct = static_cast<int>((static_cast<long>(mv) - 3300L) * 100L / 900L);
  return constrain(pct, 0, 100);
}

// -----------------------------------------------------------------------------
// NVS Storage & Minimal JSON String Extractor
// -----------------------------------------------------------------------------
bool configureOrigin(const String &candidate) {
  const bool tls = candidate.startsWith("https://");
  if (!tls && !(kAllowPlaintextHttp && candidate.startsWith("http://"))) {
    return false;
  }
  const String authority = candidate.substring(tls ? 8 : 7);
  if (authority.isEmpty() || strpbrk(authority.c_str(), "/?#@\\ \r\n\t") != nullptr) {
    return false;
  }
  hubOrigin = candidate;
  useTls = tls;
  originValid = true;
  return true;
}

void loadStorage() {
  storageReady = preferences.begin("cnp-tap", false);
  if (!storageReady) {
    Serial.println("Could not open NVS storage");
    configureOrigin(kDefaultHubOrigin);
    return;
  }
  const String savedOrigin = preferences.getString("hub_origin", "");
  if (!savedOrigin.isEmpty() && configureOrigin(savedOrigin)) {
    Serial.printf("Cached Hub origin: %s\n", hubOrigin.c_str());
  } else {
    configureOrigin(kDefaultHubOrigin);
  }
  const String savedToken = preferences.getString("token", "");
  if (isToken(savedToken)) {
    authToken = savedToken;
    nodeUuid = preferences.getString("node_uuid", "");
  }
}

void saveHubOrigin(const String &origin) {
  if (!configureOrigin(origin)) {
    return;
  }
  if (storageReady) {
    preferences.putString("hub_origin", hubOrigin);
  }
}

bool saveClaimCredentials(const String &uuid, const String &token) {
  if (!storageReady || !isToken(token)) {
    return false;
  }
  if (preferences.putString("token", token) != token.length()) {
    return false;
  }
  if (!uuid.isEmpty()) {
    preferences.putString("node_uuid", uuid);
  }
  authToken = token;
  nodeUuid = uuid;
  return true;
}

bool extractJsonString(const String &json, const char *key, char *out, size_t outSize) {
  const String needle = String("\"") + key + "\"";
  int idx = json.indexOf(needle);
  while (idx >= 0) {
    int p = idx + needle.length();
    while (p < static_cast<int>(json.length()) &&
           (json[p] == ' ' || json[p] == '\t' || json[p] == '\r' || json[p] == '\n')) {
      ++p;
    }
    if (p < static_cast<int>(json.length()) && json[p] == ':') {
      ++p;
      while (p < static_cast<int>(json.length()) &&
             (json[p] == ' ' || json[p] == '\t' || json[p] == '\r' || json[p] == '\n')) {
        ++p;
      }
      if (p < static_cast<int>(json.length()) && json[p] == '"') {
        size_t w = 0;
        for (int i = p + 1; i < static_cast<int>(json.length()) && w + 1 < outSize; ++i) {
          const char c = json[i];
          if (c == '\\' && i + 1 < static_cast<int>(json.length())) {
            out[w++] = json[++i];
            continue;
          }
          if (c == '"') {
            out[w] = '\0';
            return true;
          }
          out[w++] = c;
        }
      }
    }
    idx = json.indexOf(needle, idx + 1);
  }
  return false;
}

// -----------------------------------------------------------------------------
// Wi-Fi, mDNS Discovery & HTTP Transport
// -----------------------------------------------------------------------------
bool ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }
  if (kWifiSsid[0] == '\0') {
    Serial.println("Configure kWifiSsid in your local sketch copy");
    return false;
  }
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.begin(kWifiSsid, kWifiPassword);

  const uint64_t start = uptimeMs();
  while (WiFi.status() != WL_CONNECTED && uptimeMs() - start < kWifiConnectTimeoutMs) {
    delay(40);
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi connection timed out");
    return false;
  }
  if (useTls && kNtpServer[0] != '\0' && time(nullptr) < kEarliestClock) {
    configTime(0, 0, kNtpServer);
    const uint64_t ntpStart = uptimeMs();
    while (time(nullptr) < kEarliestClock && uptimeMs() - ntpStart < 4000) {
      delay(50);
    }
  }
  return true;
}

bool discoverHubViaMdns() {
  if (WiFi.status() != WL_CONNECTED) {
    return false;
  }
  if (!MDNS.begin(kNodeId)) {
    return false;
  }
  int found = MDNS.queryService("cunea", "tcp");
  if (found <= 0) {
    found = MDNS.queryService("cunea-node", "tcp");
  }
  bool updated = false;
  if (found > 0) {
    const IPAddress ip = MDNS.address(0);
    const uint16_t port = MDNS.port(0) ? MDNS.port(0) : kDefaultHubPort;
    if (ip != IPAddress(0, 0, 0, 0)) {
      const String discovered = String("http://") + ip.toString() + ":" + String(port);
      Serial.printf("Discovered Hub via mDNS: %s\n", discovered.c_str());
      saveHubOrigin(discovered);
      updated = true;
    }
  }
  MDNS.end();
  return updated;
}

int postJsonOnce(const char *path, const char *jsonBody, String *replyBody) {
  if (!originValid) {
    return -1;
  }
  if (useTls && (kHubCaPem[0] == '\0' || time(nullptr) < kEarliestClock)) {
    Serial.println("HTTPS requires kHubCaPem and valid NTP time");
    return -2;
  }

  NetworkClient httpSocket;
  NetworkClientSecure tlsSocket;
  NetworkClient *socket = &httpSocket;
  if (useTls) {
    tlsSocket.setCACert(kHubCaPem);
    tlsSocket.setHandshakeTimeout(4);
    socket = &tlsSocket;
  }

  HTTPClient http;
  const String url = hubOrigin + path;
  if (!http.begin(*socket, url)) {
    return -1;
  }
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  http.setReuse(false);
  http.addHeader("Content-Type", "application/json");
  if (!authToken.isEmpty()) {
    http.addHeader("Authorization", String("Bearer ") + authToken);
  }

  const int status = http.POST(jsonBody ? jsonBody : "{}");
  if (replyBody && status > 0) {
    *replyBody = http.getString();
  }
  http.end();
  return status;
}

int postJsonWithDiscoveryFallback(const char *path, const char *jsonBody, String *replyBody) {
  if (!ensureWifiConnected()) {
    return -1;
  }
  int status = postJsonOnce(path, jsonBody, replyBody);
  if (status < 0 && discoverHubViaMdns()) {
    status = postJsonOnce(path, jsonBody, replyBody);
  }
  return status;
}

void sendButtonTelemetry() {
  if (nodeUuid.isEmpty() || authToken.isEmpty()) {
    return;
  }
  const int batteryPct = readBatteryPercent();
  char body[96];
  if (batteryPct >= 0) {
    snprintf(body, sizeof(body), "{\"buttonTap\":true,\"batteryPct\":%d}", batteryPct);
  } else {
    snprintf(body, sizeof(body), "{\"buttonTap\":true}");
  }
  const String path = String("/api/nodes/") + nodeUuid + "/telemetry";
  postJsonOnce(path.c_str(), body, nullptr);
}

// -----------------------------------------------------------------------------
// Gesture Action Handlers
// -----------------------------------------------------------------------------
void handleSingleTap() {
  Serial.println("Gesture: SINGLE TAP -> Pause 15m + Log parent check-in");
  const int pauseStatus =
      postJsonWithDiscoveryFallback("/api/nursery/pause", "{\"minutes\":15}", nullptr);
  const int careStatus = postJsonWithDiscoveryFallback(
      "/api/nursery/care", "{\"text\":\"Parent check-in via tap button\"}", nullptr);
  sendButtonTelemetry();

  if ((pauseStatus >= 200 && pauseStatus < 300) || (careStatus >= 200 && careStatus < 300)) {
    // 1 gentle LED blink
    blinkLed(1, 220, 0);
  } else {
    Serial.printf("Single tap failed (pause=%d, care=%d)\n", pauseStatus, careStatus);
    blinkError();
  }
}

void handleDoubleTap() {
  rtcSootheActive = !rtcSootheActive;
  Serial.printf("Gesture: DOUBLE TAP -> Brown Noise %s\n", rtcSootheActive ? "ON" : "OFF");

  char payload[64];
  if (rtcSootheActive) {
    snprintf(payload, sizeof(payload), "{\"sound\":\"brown\",\"durationSeconds\":%lu}",
             static_cast<unsigned long>(kSootheDurationSec));
  } else {
    snprintf(payload, sizeof(payload), "{\"sound\":\"stop\"}");
  }

  const int status = postJsonWithDiscoveryFallback("/api/camera/soothe", payload, nullptr);
  sendButtonTelemetry();

  if (status >= 200 && status < 300) {
    // 2 quick blinks
    blinkLed(2, 100, 100);
  } else {
    rtcSootheActive = !rtcSootheActive;  // Revert local toggle on error
    Serial.printf("Double tap soothe failed (HTTP %d)\n", status);
    blinkError();
  }
}

void handleLongPress() {
  Serial.println("Gesture: LONG PRESS (2s) -> Quiet partner escalation");
  const int status = postJsonWithDiscoveryFallback(
      "/api/nursery/shift/escalate",
      "{\"source\":\"tap-button\",\"reason\":\"Quiet caregiver escalation\"}", nullptr);
  sendButtonTelemetry();

  if (status >= 200 && status < 300) {
    // 3 slow pulses
    blinkLed(3, 360, 260);
  } else {
    Serial.printf("Escalation failed (HTTP %d)\n", status);
    blinkError();
  }
}

void handleVeryLongPressPairing() {
  Serial.println("Gesture: VERY LONG PRESS (8s) -> CNP v0.1 pairing mode");
  if (strlen(kPairCode) != 6) {
    Serial.println("Configure 6-digit kPairCode in your local sketch copy before pairing");
    blinkError();
    return;
  }

  // Visual strobe while connecting and claiming
  blinkLed(4, 70, 70);
  if (!ensureWifiConnected()) {
    blinkError();
    return;
  }
  discoverHubViaMdns();

  char body[384];
  int len = 0;
  if (isToken(kPairSecret)) {
    len = snprintf(body, sizeof(body),
                   "{\"code\":\"%s\",\"secret\":\"%s\",\"name\":\"%s\",\"role\":\"sense\","
                   "\"room\":\"%s\",\"capabilities\":[\"button\"],"
                   "\"dataTier\":\"semantic_only\",\"firmware\":\"%s\"}",
                   kPairCode, kPairSecret, kNodeName, kNodeRoom, kFirmwareVersion);
  } else {
    len = snprintf(body, sizeof(body),
                   "{\"code\":\"%s\",\"name\":\"%s\",\"role\":\"sense\","
                   "\"room\":\"%s\",\"capabilities\":[\"button\"],"
                   "\"dataTier\":\"semantic_only\",\"firmware\":\"%s\"}",
                   kPairCode, kNodeName, kNodeRoom, kFirmwareVersion);
  }
  if (len < 0 || static_cast<size_t>(len) >= sizeof(body)) {
    blinkError();
    return;
  }

  String reply;
  const int status = postJsonOnce("/api/nodes/claim", body, &reply);
  if (status != 200 && status != 201) {
    Serial.printf("CNP claim failed (HTTP %d)\n", status);
    blinkError();
    return;
  }

  char tokenBuf[64] = {};
  char uuidBuf[48] = {};
  if (!extractJsonString(reply, "token", tokenBuf, sizeof(tokenBuf)) || !isToken(tokenBuf)) {
    Serial.println("CNP claim reply missing valid 43-char token");
    blinkError();
    return;
  }
  extractJsonString(reply, "id", uuidBuf, sizeof(uuidBuf));

  if (!saveClaimCredentials(uuidBuf, tokenBuf)) {
    Serial.println("Failed to save credentials to NVS");
    blinkError();
    return;
  }

  Serial.printf("Claimed Cunea tap button (%s)\n", uuidBuf[0] ? uuidBuf : kNodeId);
  // Solid 1.5s confirmation glow
  setLed(true);
  delay(1500);
  setLed(false);
}

void dispatchGesture(Gesture gesture) {
  switch (gesture) {
    case Gesture::kSingleTap:
      handleSingleTap();
      break;
    case Gesture::kDoubleTap:
      handleDoubleTap();
      break;
    case Gesture::kLongPress:
      handleLongPress();
      break;
    case Gesture::kVeryLongPress:
      handleVeryLongPressPairing();
      break;
    default:
      break;
  }
  lastActivityAtMs = uptimeMs();
}

// -----------------------------------------------------------------------------
// Multi-Gesture Hardware Button State Machine
// -----------------------------------------------------------------------------
Gesture captureGestureFromPress(bool wokeFromDeepSleep) {
  const uint64_t startMs = uptimeMs();
  const uint32_t bootBiasMs = wokeFromDeepSleep ? kWakeBootCompensationMs : 0;
  bool crossedLong = false;
  bool crossedVeryLong = false;

  // Measure initial hold duration, giving subtle visual ticks at 2s and 8s thresholds.
  while (buttonPressed()) {
    const uint64_t heldMs = (uptimeMs() - startMs) + bootBiasMs;
    if (!crossedLong && heldMs >= kLongPressMs) {
      crossedLong = true;
      blinkLed(1, 50, 0);
    }
    if (!crossedVeryLong && heldMs >= kVeryLongPressMs) {
      crossedVeryLong = true;
      blinkLed(2, 50, 50);
      break;
    }
    delay(10);
  }

  // Wait for release debounce
  delay(kDebounceMs);
  const uint64_t firstHeldMs = (uptimeMs() - startMs) + bootBiasMs;
  if (crossedVeryLong || firstHeldMs >= kVeryLongPressMs) {
    while (buttonPressed()) {
      delay(10);
    }
    return Gesture::kVeryLongPress;
  }
  if (firstHeldMs >= kLongPressMs) {
    return Gesture::kLongPress;
  }
  if (firstHeldMs > kShortPressMaxMs) {
    // Mid-length press between 650ms and 2000ms: treat safely as single tap check-in.
    return Gesture::kSingleTap;
  }

  // Short press detected: listen for a second tap within the double-tap window.
  const uint64_t gapStartMs = uptimeMs();
  while (uptimeMs() - gapStartMs < kDoubleTapGapMs) {
    if (buttonPressed()) {
      delay(kDebounceMs);
      if (buttonPressed()) {
        const uint64_t secondStart = uptimeMs();
        while (buttonPressed() && (uptimeMs() - secondStart) < kLongPressMs) {
          delay(10);
        }
        delay(kDebounceMs);
        return Gesture::kDoubleTap;
      }
    }
    delay(8);
  }
  return Gesture::kSingleTap;
}

// -----------------------------------------------------------------------------
// Deep-Sleep Power Management (Multi-Month LiPo Battery Life)
// -----------------------------------------------------------------------------
void enterDeepSleep() {
  if (!kEnableDeepSleep || !isRtcWakePin(kButtonPin)) {
    return;
  }

  // Ensure button is released so we do not immediately re-trigger wakeup.
  while (buttonPressed()) {
    delay(20);
  }
  delay(kDebounceMs);

  setLed(false);
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);

  gpio_pullup_en(static_cast<gpio_num_t>(kButtonPin));
  gpio_pulldown_dis(static_cast<gpio_num_t>(kButtonPin));
  const uint64_t wakeMask = 1ULL << kButtonPin;
  esp_deep_sleep_enable_gpio_wakeup(wakeMask, ESP_GPIO_WAKEUP_GPIO_LOW);

  Serial.println("Entering ESP32-C3 deep sleep until next button press");
  Serial.flush();
  esp_deep_sleep_start();
}

}  // namespace

void setup() {
  Serial.begin(115200);
  ++rtcBootCount;

  pinMode(kButtonPin, INPUT_PULLUP);
  if (kLedPin >= 0) {
    pinMode(kLedPin, OUTPUT);
    setLed(false);
  }
  if (kBatteryAdcPin >= 0) {
    analogReadResolution(12);
    pinMode(kBatteryAdcPin, INPUT);
  }

  if (!validNodeId()) {
    Serial.println("Set a valid lowercase DNS label for kNodeId");
  }
  loadStorage();
  lastActivityAtMs = uptimeMs();

  const esp_sleep_wakeup_cause_t wakeCause = esp_sleep_get_wakeup_cause();
  if (wakeCause == ESP_SLEEP_WAKEUP_GPIO) {
    // Woken directly by a button press from deep sleep: capture the full gesture immediately.
    const Gesture gesture = captureGestureFromPress(true);
    dispatchGesture(gesture);
    enterDeepSleep();
  } else {
    Serial.printf("Cunea Crib Tap Button booted (count=%lu, deepSleep=%s, pin=GPIO%d)\n",
                  static_cast<unsigned long>(rtcBootCount),
                  (kEnableDeepSleep && isRtcWakePin(kButtonPin)) ? "on" : "off", kButtonPin);
    blinkLed(1, 80, 0);
  }
}

void loop() {
  if (buttonPressed()) {
    delay(kDebounceMs);
    if (buttonPressed()) {
      const Gesture gesture = captureGestureFromPress(false);
      dispatchGesture(gesture);
    }
  }

  if (kEnableDeepSleep && isRtcWakePin(kButtonPin) &&
      (uptimeMs() - lastActivityAtMs >= kIdleBeforeSleepMs)) {
    enterDeepSleep();
  }

  delay(10);
}
