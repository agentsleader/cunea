#include <Arduino.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <NetworkClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <Wire.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <string.h>
#include <time.h>

namespace {

// Set commissioning values in a local copy. Leave plaintext disabled on normal LANs.
constexpr char kNodeId[] = "sense-01";
constexpr char kWifiSsid[] = "";
constexpr char kWifiPassword[] = "";
constexpr char kCoreOrigin[] = "https://core.example:8443";
constexpr char kCoreCaPem[] = "";
constexpr char kNtpServer[] = "";
constexpr char kClaimCode[] = "";
constexpr bool kAllowPlaintextHttp = false;
constexpr bool kUseMr60bha1 = false;

#if CONFIG_IDF_TARGET_ESP32C6
constexpr int kSda = 20;
constexpr int kScl = 21;
constexpr int kRadarRx = 18;
constexpr int kRadarTx = 19;
constexpr int kPairPin = 22;
#elif CONFIG_IDF_TARGET_ESP32S3
constexpr int kSda = 8;
constexpr int kScl = 9;
constexpr int kRadarRx = 17;
constexpr int kRadarTx = 18;
constexpr int kPairPin = 4;
#else
#error "Select an ESP32-C6 or ESP32-S3 board."
#endif

constexpr char kInfoPath[] = "/api/cnp/v0/info";
constexpr uint16_t kInfoPort = 8080;
constexpr uint8_t kSht41Address = 0x44;
constexpr uint32_t kSampleIntervalMs = 15000;
constexpr uint32_t kPairHoldMs = 2000;
constexpr uint32_t kPairWindowMs = 60000;
constexpr uint32_t kDebounceMs = 30;
constexpr uint32_t kRadarRecentMs = 5000;
constexpr uint32_t kRadarGapMs = 100;
constexpr size_t kTokenLength = 43;
constexpr time_t kEarliestClock = 1704067200;  // 2024-01-01 UTC

struct ClimateSample {
  bool valid;
  float temperatureC;
  float humidityPct;
};

WebServer infoServer(kInfoPort);
Preferences preferences;
String credentialPrefix;
String telemetryToken;
bool storageReady = false;
bool telemetryPaused = false;
bool useTls = true;
bool originValid = false;
bool lanOnline = false;
bool mdnsActive = false;
bool clockRequested = false;
char bootId[33] = {};
uint32_t sequence = 0;
uint64_t lastSampleAt = 0;

int rawButton = HIGH;
int stableButton = HIGH;
bool holdHandled = true;
bool pairing = false;
uint64_t buttonChangedAt = 0;
uint64_t pressedAt = 0;
uint64_t pairingStartedAt = 0;

constexpr uint8_t kLdHeader[] = {0xF4, 0xF3, 0xF2, 0xF1};
constexpr uint8_t kLdTrailer[] = {0xF8, 0xF7, 0xF6, 0xF5};
constexpr uint8_t kMrHeader[] = {0x53, 0x59};
constexpr uint8_t kMrTrailer[] = {0x54, 0x43};
constexpr size_t kRadarPrefixSize = 6;  // Both protocols finish the length field here.
uint8_t radarFrame[96] = {};
size_t radarUsed = 0;
size_t radarExpected = 0;
uint64_t radarLastByteAt = 0;
uint64_t radarLastFrameAt = 0;
bool radarSeen = false;

uint64_t uptimeMs() {
  return static_cast<uint64_t>(esp_timer_get_time()) / 1000;
}

bool isLowerAlnum(char c) {
  return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

bool validNodeId() {
  const size_t length = strlen(kNodeId);
  if (length == 0 || length > 48 || !isLowerAlnum(kNodeId[0]) ||
      !isLowerAlnum(kNodeId[length - 1])) {
    return false;
  }
  for (size_t i = 0; i < length; ++i) {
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

bool configureOrigin() {
  const String origin(kCoreOrigin);
  useTls = origin.startsWith("https://");
  if (!useTls && !(kAllowPlaintextHttp && origin.startsWith("http://"))) {
    return false;
  }
  const String authority = origin.substring(useTls ? 8 : 7);
  return authority.length() > 0 && !strpbrk(authority.c_str(), "/?#@\\ \r\n\t");
}

void loadCredentials() {
  credentialPrefix = String(kCoreOrigin) + "|" + kNodeId + "|";
  storageReady = preferences.begin("cnp-sense", false);
  if (!storageReady) {
    Serial.println("Could not open credential storage");
    return;
  }
  const String saved = preferences.getString("claim", "");
  if (saved.startsWith(credentialPrefix)) {
    const String candidate = saved.substring(credentialPrefix.length());
    if (isToken(candidate)) {
      telemetryToken = candidate;
    }
  }
}

void updateButton(uint64_t now) {
  const int reading = digitalRead(kPairPin);
  if (reading != rawButton) {
    rawButton = reading;
    buttonChangedAt = now;
  }
  if (rawButton != stableButton && now - buttonChangedAt >= kDebounceMs) {
    stableButton = rawButton;
    pressedAt = now;
    holdHandled = false;
  }
  if (stableButton == LOW && rawButton == LOW && !holdHandled &&
      now - pressedAt >= kPairHoldMs) {
    holdHandled = true;
    if (telemetryToken.isEmpty()) {
      pairing = true;
      pairingStartedAt = now;
      Serial.println("Pairing window opened");
    }
  }
  if (pairing && now - pairingStartedAt >= kPairWindowMs) {
    pairing = false;
    Serial.println("Pairing window expired");
  }
}

void serveInfo() {
  char body[200];
  snprintf(body, sizeof(body),
           "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"role\":\"sense\","
           "\"profile\":\"maker\",\"claimed\":%s,\"pairing\":%s}",
           kNodeId, telemetryToken.isEmpty() ? "false" : "true", pairing ? "true" : "false");
  infoServer.sendHeader("Cache-Control", "no-store");
  infoServer.send(200, "application/json", body);
}

void updateConnectivity() {
  const bool connected = WiFi.status() == WL_CONNECTED;
  if (connected == lanOnline) {
    return;
  }
  lanOnline = connected;
  if (!lanOnline) {
    if (mdnsActive) {
      MDNS.end();
      mdnsActive = false;
    }
    infoServer.stop();
    return;
  }

  if (bootId[0] == '\0') {
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    for (size_t i = 0; i < sizeof(bytes); ++i) {
      snprintf(bootId + i * 2, 3, "%02x", static_cast<unsigned>(bytes[i]));
    }
  }
  if (useTls && !clockRequested && kNtpServer[0] != '\0') {
    configTime(0, 0, kNtpServer);
    clockRequested = true;
  }

  infoServer.begin();
  if (MDNS.begin(kNodeId)) {
    mdnsActive = true;
    if (MDNS.addService("cunea-node", "tcp", kInfoPort)) {
      MDNS.addServiceTxt("cunea-node", "tcp", "v", "0.1");
      MDNS.addServiceTxt("cunea-node", "tcp", "id", kNodeId);
      MDNS.addServiceTxt("cunea-node", "tcp", "role", "sense");
      MDNS.addServiceTxt("cunea-node", "tcp", "profile", "maker");
      return;
    }
  }
  Serial.println("CNP mDNS advertisement failed");
}

uint8_t shtCrc(const uint8_t *word) {
  uint8_t crc = 0xFF;
  for (size_t i = 0; i < 2; ++i) {
    crc ^= word[i];
    for (int bit = 0; bit < 8; ++bit) {
      const uint8_t shifted = static_cast<uint8_t>(crc << 1);
      crc = (crc & 0x80) ? (shifted ^ 0x31) : shifted;
    }
  }
  return crc;
}

ClimateSample readClimate() {
  Wire.beginTransmission(kSht41Address);
  Wire.write(0xFD);
  if (Wire.endTransmission() != 0) {
    return {};
  }
  delay(10);  // SHT41 high-repeatability conversion.

  uint8_t result[6];
  if (Wire.requestFrom(kSht41Address, sizeof(result)) != sizeof(result)) {
    return {};
  }
  for (uint8_t &byte : result) {
    byte = static_cast<uint8_t>(Wire.read());
  }
  if (shtCrc(result) != result[2] || shtCrc(result + 3) != result[5]) {
    return {};
  }
  const uint16_t temperature = (result[0] << 8) | result[1];
  const uint16_t humidity = (result[3] << 8) | result[4];
  const float rh = -6.0f + 125.0f * humidity / 65535.0f;
  return {true, -45.0f + 175.0f * temperature / 65535.0f, constrain(rh, 0.0f, 100.0f)};
}

// Frame recognition only. Interpret vendor-specific measurements in a separate decoder.
bool validRadarFrame() {
  if (!kUseMr60bha1) {
    return memcmp(radarFrame + radarUsed - sizeof(kLdTrailer), kLdTrailer,
                  sizeof(kLdTrailer)) == 0;
  }
  const size_t checksumAt = radarUsed - sizeof(kMrTrailer) - 1;
  uint8_t sum = 0;
  for (size_t i = 0; i < checksumAt; ++i) {
    sum += radarFrame[i];
  }
  return sum == radarFrame[checksumAt] &&
         memcmp(radarFrame + checksumAt + 1, kMrTrailer, sizeof(kMrTrailer)) == 0;
}

void pushRadarByte(uint8_t byte, uint64_t now) {
  const uint8_t *header = kUseMr60bha1 ? kMrHeader : kLdHeader;
  const size_t headerSize = kUseMr60bha1 ? sizeof(kMrHeader) : sizeof(kLdHeader);
  if (now - radarLastByteAt > kRadarGapMs) {
    radarUsed = 0;
  }
  radarLastByteAt = now;
  if (radarUsed < headerSize && byte != header[radarUsed]) {
    radarUsed = 0;
    if (byte != header[0]) {
      return;
    }
  }
  radarFrame[radarUsed++] = byte;
  if (radarUsed == kRadarPrefixSize) {
    const size_t payloadSize = kUseMr60bha1 ? (radarFrame[4] << 8) | radarFrame[5]
                                          : (radarFrame[5] << 8) | radarFrame[4];
    const size_t footerSize = kUseMr60bha1 ? sizeof(kMrTrailer) + 1 : sizeof(kLdTrailer);
    radarExpected = kRadarPrefixSize + payloadSize + footerSize;
    if (radarExpected > sizeof(radarFrame) || (!kUseMr60bha1 && payloadSize < 13)) {
      radarUsed = 0;
    }
  } else if (radarUsed > kRadarPrefixSize && radarUsed == radarExpected) {
    if (validRadarFrame()) {
      radarSeen = true;
      radarLastFrameAt = now;
    }
    radarUsed = 0;
  }
}

void pollRadar(uint64_t now) {
  for (size_t budget = 512; budget > 0 && Serial1.available() > 0; --budget) {
    const int byte = Serial1.read();
    if (byte < 0) {
      return;
    }
    pushRadarByte(static_cast<uint8_t>(byte), now);
  }
}

bool transportReady() {
  return lanOnline && originValid &&
         (!useTls || (kCoreCaPem[0] != '\0' && time(nullptr) >= kEarliestClock));
}

int postNode(const char *route, const String &credential, const char *json, String *claimReply) {
  NetworkClient httpSocket;
  NetworkClientSecure tlsSocket;
  NetworkClient *socket = &httpSocket;
  if (useTls) {
    tlsSocket.setCACert(kCoreCaPem);
    tlsSocket.setHandshakeTimeout(4);
    socket = &tlsSocket;
  }

  HTTPClient http;
  const String url = String(kCoreOrigin) + "/api/nodes/" + kNodeId + "/" + route;
  if (!http.begin(*socket, url)) {
    return -1;
  }
  http.setConnectTimeout(2000);
  http.setTimeout(2500);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  http.setReuse(false);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + credential);
  const char *responseHeaders[] = {"Transfer-Encoding"};
  if (claimReply) {
    http.collectHeaders(responseHeaders, 1);
  }
  const int status = http.POST(json);
  if (claimReply && status == 200 && http.getSize() == static_cast<int>(kTokenLength) &&
      !http.hasHeader("Transfer-Encoding")) {
    char token[kTokenLength + 1] = {};
    if (http.getStream().readBytes(token, kTokenLength) == kTokenLength) {
      *claimReply = token;
    }
  }
  http.end();
  return status;
}

void claimNode() {
  pairing = false;  // A further attempt requires a new hold.
  if (!storageReady || !isToken(kClaimCode)) {
    Serial.println("Claim requires credential storage and a valid local claim code");
    return;
  }
  char body[128];
  snprintf(body, sizeof(body),
           "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"role\":\"sense\"}", kNodeId);
  String reply;
  const int status = postNode("claim", kClaimCode, body, &reply);
  if (status != 200 || !isToken(reply)) {
    Serial.printf("Claim failed (status %d or invalid response body)\n", status);
    return;
  }
  const String record = credentialPrefix + reply;
  if (preferences.putString("claim", record) != record.length()) {
    Serial.println("Could not write telemetry credential");
    return;
  }
  telemetryToken = reply;
  Serial.println("Claimed by Core");
}

void sendSample(uint64_t now) {
  const auto climate = readClimate();
  char temperature[16] = "null";
  char humidity[16] = "null";
  if (climate.valid) {
    snprintf(temperature, sizeof(temperature), "%.2f", climate.temperatureC);
    snprintf(humidity, sizeof(humidity), "%.2f", climate.humidityPct);
  }
  char body[512];
  const int length = snprintf(
      body, sizeof(body),
      "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%lu,"
      "\"type\":\"sense.environment.sample\",\"tier\":\"semantic_only\",\"observed_at\":null,"
      "\"uptime_ms\":%llu,\"data\":{\"climate_status\":\"%s\",\"temperature_c\":%s,"
      "\"humidity_pct\":%s,\"radar_status\":\"framing_only\",\"radar_frame_seen\":%s}}",
      kNodeId, bootId, static_cast<unsigned long>(++sequence), static_cast<unsigned long long>(now),
      climate.valid ? "ok" : "unavailable", temperature, humidity,
      radarSeen && now - radarLastFrameAt <= kRadarRecentMs ? "true" : "false");
  if (length < 0 || static_cast<size_t>(length) >= sizeof(body)) {
    Serial.println("Could not encode telemetry");
    return;
  }
  const int status = postNode("telemetry", telemetryToken, body, nullptr);
  if (status != 204) {
    Serial.printf("Telemetry status %d\n", status);
  }
  if (status == 401 || status == 403) {
    telemetryPaused = true;
    Serial.println("Telemetry paused after authorization failure");
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  pinMode(kPairPin, INPUT_PULLUP);
  rawButton = stableButton = digitalRead(kPairPin);

  Wire.begin(kSda, kScl, 100000);
  Serial1.setRxBufferSize(2048);
  Serial1.begin(kUseMr60bha1 ? 115200 : 256000, SERIAL_8N1, kRadarRx, kRadarTx);

  if (!validNodeId() || kWifiSsid[0] == '\0') {
    Serial.println("Set a valid node ID and Wi-Fi SSID in the local sketch");
    return;
  }
  originValid = configureOrigin();
  if (!originValid || (useTls && (kCoreCaPem[0] == '\0' || kNtpServer[0] == '\0'))) {
    Serial.println("Set a valid Core origin and, for HTTPS, provision a CA and local time source");
  }
  if (!useTls && originValid) {
    Serial.println("Plaintext maker traffic enabled for an isolated bench");
  }
  loadCredentials();
  infoServer.on(kInfoPath, HTTP_GET, serveInfo);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(kWifiSsid, kWifiPassword);
}

void loop() {
  updateConnectivity();
  const uint64_t now = uptimeMs();
  updateButton(now);
  pollRadar(now);
  if (transportReady()) {
    if (pairing && telemetryToken.isEmpty()) {
      claimNode();
    } else if (!telemetryPaused && !telemetryToken.isEmpty() &&
               now - lastSampleAt >= kSampleIntervalMs) {
      lastSampleAt = now;
      sendSample(now);
    }
  }
  if (lanOnline) {
    infoServer.handleClient();
  }
  delay(2);
}
