#include <Arduino.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <NetworkClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <esp_wifi.h>
#include <math.h>
#include <string.h>
#include <time.h>

namespace {

// Commissioning placeholders: populate in a private local copy only.
// Never commit real Wi-Fi credentials, IP addresses, or certificates.
constexpr char kNodeId[] = "sense-csi-01";
constexpr char kWifiSsid[] = "";
constexpr char kWifiPassword[] = "";
constexpr char kCoreOrigin[] = "https://core.example:8443";
constexpr char kCoreCaPem[] = "";
constexpr char kNtpServer[] = "";
constexpr char kClaimCode[] = "";
constexpr bool kAllowPlaintextHttp = false;

#if CONFIG_IDF_TARGET_ESP32C6
constexpr int kPairPin = 9;  // Onboard BOOT button on ESP32-C6 DevKitC-1 (or GPIO22 for external switch)
#elif CONFIG_IDF_TARGET_ESP32S3
constexpr int kPairPin = 0;  // Onboard BOOT button on ESP32-S3 DevKitC-1
#else
#error "Select an ESP32-C6 or ESP32-S3 board."
#endif

constexpr char kInfoPath[] = "/api/cnp/v0/info";
constexpr uint16_t kInfoPort = 8080;
constexpr uint16_t kProbeUdpPort = 43199;
constexpr uint32_t kProbeIntervalMs = 50;        // 20 Hz CSI excitation probe
constexpr uint32_t kTelemetryIntervalMs = 5000;  // 5 s semantic telemetry cadence
constexpr uint32_t kPairHoldMs = 2000;
constexpr uint32_t kPairWindowMs = 60000;
constexpr uint32_t kDebounceMs = 30;
constexpr size_t kTokenLength = 43;
constexpr time_t kEarliestClock = 1704067200;  // 2024-01-01 UTC

// Signal processing parameters for 0.25-1.2 Hz (15-72 BPM) respiratory band.
constexpr float kSampleRateHz = 20.0f;
constexpr float kDtSec = 1.0f / kSampleRateHz;
constexpr float kBandLowHz = 0.25f;
constexpr float kBandHighHz = 1.20f;
constexpr size_t kCsiRingSize = 64;   // Power of two
constexpr size_t kWindowSize = 200;   // 10 seconds at 20 Hz
constexpr size_t kMinLagSamples = 16; // 0.80 s -> 75 BPM upper bound
constexpr size_t kMaxLagSamples = 80; // 4.00 s -> 15 BPM lower bound
constexpr float kTwoPi = 6.28318530718f;

struct RawCsiSummary {
  float meanAmplitude;
  float subcarrierStd;
  int8_t rssi;
  uint64_t timestampMs;
};

struct RadarEstimate {
  bool presence;
  const char *motionLevel;
  const char *breathingStatus;
  bool hasRate;
  float rateBpm;
  float confidence;
  float packetsPerSec;
  int rssiDbm;
};

portMUX_TYPE csiMux = portMUX_INITIALIZER_UNLOCKED;
RawCsiSummary csiRing[kCsiRingSize] = {};
volatile size_t csiHead = 0;
volatile size_t csiTail = 0;
volatile uint32_t csiPacketCounter = 0;

// Rolling 20 Hz DSP buffers (accessed only from loop()).
float respWindow[kWindowSize] = {};
size_t respWriteIdx = 0;
size_t respCount = 0;
float hpPrevInput = 0.0f;
float hpPrevOutput = 0.0f;
float lpPrevOutput = 0.0f;
float envMean = 0.0f;
float envVar = 0.0f;
float noiseFloor = 1.2f;
float motionEnergy = 0.0f;
int lastRssi = -60;
uint32_t lastPpsCount = 0;
uint64_t lastPpsAtMs = 0;
float currentPacketsPerSec = 0.0f;
uint64_t lastProbeAtMs = 0;
uint64_t lastSampleBinMs = 0;
float binAmplitudeSum = 0.0f;
float binSubcarrierStdSum = 0.0f;
uint32_t binSampleCount = 0;

WebServer infoServer(kInfoPort);
WiFiUDP probeUdp;
Preferences preferences;
String credentialPrefix;
String telemetryToken;
bool storageReady = false;
bool telemetryPaused = false;
bool useTls = true;
bool originValid = false;
bool lanOnline = false;
bool mdnsActive = false;
bool csiEnabled = false;
bool clockRequested = false;
char bootId[33] = {};
uint32_t sequence = 0;
uint64_t lastTelemetryAt = 0;

int rawButton = HIGH;
int stableButton = HIGH;
bool holdHandled = true;
bool pairing = false;
uint64_t buttonChangedAt = 0;
uint64_t pressedAt = 0;
uint64_t pairingStartedAt = 0;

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
  storageReady = preferences.begin("cnp-csi", false);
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
      Serial.println("Pairing window opened (60 s)");
    }
  }
  if (pairing && now - pairingStartedAt >= kPairWindowMs) {
    pairing = false;
    Serial.println("Pairing window expired");
  }
}

// Fast Wi-Fi CSI callback: computes compact subcarrier amplitude mean/std only.
// Raw CSI buffers are discarded immediately and never leave the device.
void IRAM_ATTR csiRxCallback(void *ctx, wifi_csi_info_t *info) {
  (void)ctx;
  if (!info || !info->buf || info->len < 8) {
    return;
  }

  const int8_t *iq = reinterpret_cast<const int8_t *>(info->buf);
  const size_t totalPairs = static_cast<size_t>(info->len) / 2;
  // Skip DC / guard edge subcarriers when enough subcarriers are present.
  const size_t startIdx = totalPairs > 12 ? 4 : 0;
  const size_t endIdx = totalPairs > 12 ? (totalPairs - 4) : totalPairs;

  float sum = 0.0f;
  float sumSq = 0.0f;
  uint32_t validCount = 0;

  for (size_t i = startIdx; i < endIdx; ++i) {
    const float imagVal = static_cast<float>(iq[2 * i]);
    const float realVal = static_cast<float>(iq[2 * i + 1]);
    const float ampSq = realVal * realVal + imagVal * imagVal;
    if (ampSq < 1.0f) {
      continue;  // Null subcarrier
    }
    const float amp = sqrtf(ampSq);
    sum += amp;
    sumSq += amp * amp;
    ++validCount;
  }

  if (validCount < 4) {
    return;
  }

  const float mean = sum / static_cast<float>(validCount);
  const float variance = fmaxf(0.0f, (sumSq / static_cast<float>(validCount)) - (mean * mean));
  const RawCsiSummary summary = {
      mean,
      sqrtf(variance),
      info->rx_ctrl.rssi,
      static_cast<uint64_t>(esp_timer_get_time()) / 1000,
  };

  portENTER_CRITICAL_ISR(&csiMux);
  const size_t nextHead = (csiHead + 1) & (kCsiRingSize - 1);
  if (nextHead != csiTail) {
    csiRing[csiHead] = summary;
    csiHead = nextHead;
  }
  ++csiPacketCounter;
  portEXIT_CRITICAL_ISR(&csiMux);
}

bool startWifiCsi() {
  if (csiEnabled) {
    return true;
  }

#if CONFIG_SOC_WIFI_HE_SUPPORT
  wifi_csi_config_t config = {};
  config.enable = 1;
  config.acquire_csi_legacy = 1;
  config.acquire_csi_ht20 = 1;
  config.acquire_csi_ht40 = 0;
  config.acquire_csi_su = 1;
  config.acquire_csi_mu = 0;
  config.acquire_csi_dcm = 0;
  config.acquire_csi_beamformed = 0;
  config.acquire_csi_he_stbc = 0;
  config.val_scale_cfg = 0;
  config.dump_ack_en = 0;
#else
  wifi_csi_config_t config = {};
  config.lltf_en = true;
  config.htltf_en = true;
  config.stbc_htltf2_en = true;
  config.ltf_merge_en = true;
  config.channel_filter_en = true;
  config.manu_scale = false;
  config.shift = 0;
#endif

  if (esp_wifi_set_csi_config(&config) != ESP_OK) {
    Serial.println("esp_wifi_set_csi_config failed");
    return false;
  }
  if (esp_wifi_set_csi_rx_cb(&csiRxCallback, nullptr) != ESP_OK) {
    Serial.println("esp_wifi_set_csi_rx_cb failed");
    return false;
  }
  if (esp_wifi_set_csi(true) != ESP_OK) {
    Serial.println("esp_wifi_set_csi(true) failed");
    return false;
  }
  csiEnabled = true;
  Serial.println("Wi-Fi CSI capture active");
  return true;
}

void stopWifiCsi() {
  if (!csiEnabled) {
    return;
  }
  esp_wifi_set_csi(false);
  esp_wifi_set_csi_rx_cb(nullptr, nullptr);
  csiEnabled = false;
}

void sendCsiProbe(uint64_t now) {
  if (!lanOnline || now - lastProbeAtMs < kProbeIntervalMs) {
    return;
  }
  lastProbeAtMs = now;
  const IPAddress gateway = WiFi.gatewayIP();
  if (gateway == IPAddress(0, 0, 0, 0)) {
    return;
  }
  static const uint8_t kProbePayload[4] = {'C', 'S', 'I', 0x01};
  probeUdp.beginPacket(gateway, kProbeUdpPort);
  probeUdp.write(kProbePayload, sizeof(kProbePayload));
  probeUdp.endPacket();
}

void pushResampledCsi(float meanAmp, float subStd) {
  // Adaptive mean/variance tracking for presence & motion detection.
  if (respCount == 0) {
    envMean = meanAmp;
    envVar = 0.0f;
  }
  const float delta = meanAmp - envMean;
  envMean += 0.02f * delta;
  envVar += 0.04f * (delta * delta - envVar);

  // Instantaneous movement indicator combining temporal drift and subcarrier dispersion.
  const float instantEnergy = sqrtf(fmaxf(0.0f, envVar)) + 0.35f * fabsf(subStd - noiseFloor);
  motionEnergy = 0.85f * motionEnergy + 0.15f * instantEnergy;

  // Slowly adapt empty-room noise floor downward or during very quiet intervals.
  if (instantEnergy < noiseFloor * 1.15f) {
    noiseFloor = 0.995f * noiseFloor + 0.005f * subStd;
  } else {
    noiseFloor = 0.9995f * noiseFloor + 0.0005f * subStd;
  }

  // First-order 0.25 Hz high-pass -> 1.20 Hz low-pass respiratory bandpass filter.
  const float rcHp = 1.0f / (kTwoPi * kBandLowHz);
  const float alphaHp = rcHp / (rcHp + kDtSec);
  const float hpOut = alphaHp * (hpPrevOutput + meanAmp - hpPrevInput);
  hpPrevInput = meanAmp;
  hpPrevOutput = hpOut;

  const float rcLp = 1.0f / (kTwoPi * kBandHighHz);
  const float alphaLp = kDtSec / (rcLp + kDtSec);
  const float bpOut = lpPrevOutput + alphaLp * (hpOut - lpPrevOutput);
  lpPrevOutput = bpOut;

  respWindow[respWriteIdx] = bpOut;
  respWriteIdx = (respWriteIdx + 1) % kWindowSize;
  if (respCount < kWindowSize) {
    ++respCount;
  }
}

void processCsiBuffer(uint64_t now) {
  RawCsiSummary batch[16];
  size_t pulled = 0;

  portENTER_CRITICAL(&csiMux);
  while (csiTail != csiHead && pulled < 16) {
    batch[pulled++] = csiRing[csiTail];
    csiTail = (csiTail + 1) & (kCsiRingSize - 1);
  }
  const uint32_t totalPackets = csiPacketCounter;
  portEXIT_CRITICAL(&csiMux);

  for (size_t i = 0; i < pulled; ++i) {
    binAmplitudeSum += batch[i].meanAmplitude;
    binSubcarrierStdSum += batch[i].subcarrierStd;
    ++binSampleCount;
    lastRssi = batch[i].rssi;
  }

  if (lastSampleBinMs == 0) {
    lastSampleBinMs = now;
  }
  if (now - lastSampleBinMs >= kProbeIntervalMs) {
    lastSampleBinMs = now;
    if (binSampleCount > 0) {
      const float avgAmp = binAmplitudeSum / static_cast<float>(binSampleCount);
      const float avgStd = binSubcarrierStdSum / static_cast<float>(binSampleCount);
      pushResampledCsi(avgAmp, avgStd);
      binAmplitudeSum = 0.0f;
      binSubcarrierStdSum = 0.0f;
      binSampleCount = 0;
    }
  }

  if (now - lastPpsAtMs >= 1000) {
    const float elapsedSec = static_cast<float>(now - lastPpsAtMs) / 1000.0f;
    if (elapsedSec > 0.0f) {
      currentPacketsPerSec = static_cast<float>(totalPackets - lastPpsCount) / elapsedSec;
    }
    lastPpsCount = totalPackets;
    lastPpsAtMs = now;
  }
}

RadarEstimate computeRadarEstimate() {
  RadarEstimate out = {false, "still", "calibrating", false, 0.0f, 0.0f,
                       currentPacketsPerSec, lastRssi};

  if (respCount < 160 || currentPacketsPerSec < 8.0f) {
    return out;
  }

  // Classify presence & motion relative to adaptive baseline.
  const float presenceThreshold = 0.55f;
  const float activeMotionThreshold = 2.60f;
  const float subtleMotionThreshold = 1.15f;

  out.presence = motionEnergy >= presenceThreshold;
  if (!out.presence) {
    out.motionLevel = "still";
    out.breathingStatus = "no_presence";
    return out;
  }

  if (motionEnergy >= activeMotionThreshold) {
    out.motionLevel = "active";
    out.breathingStatus = "motion_artifact";
    return out;
  }
  out.motionLevel = motionEnergy >= subtleMotionThreshold ? "subtle" : "still";

  // Linearize ring window oldest -> newest and compute normalized autocorrelation
  // across respiratory lags (15-72 BPM).
  float signal[kWindowSize];
  float mean = 0.0f;
  for (size_t i = 0; i < kWindowSize; ++i) {
    const size_t idx = (respWriteIdx + i) % kWindowSize;
    signal[i] = respWindow[idx];
    mean += signal[i];
  }
  mean /= static_cast<float>(kWindowSize);

  float zeroLagEnergy = 0.0f;
  for (size_t i = 0; i < kWindowSize; ++i) {
    signal[i] -= mean;
    zeroLagEnergy += signal[i] * signal[i];
  }
  if (zeroLagEnergy < 1e-3f) {
    out.breathingStatus = "uncertain";
    return out;
  }

  size_t bestLag = 0;
  float bestCorr = -1.0f;
  for (size_t lag = kMinLagSamples; lag <= kMaxLagSamples; ++lag) {
    float dot = 0.0f;
    float normA = 0.0f;
    float normB = 0.0f;
    const size_t limit = kWindowSize - lag;
    for (size_t i = 0; i < limit; ++i) {
      dot += signal[i] * signal[i + lag];
      normA += signal[i] * signal[i];
      normB += signal[i + lag] * signal[i + lag];
    }
    const float denom = sqrtf(normA * normB);
    if (denom > 1e-4f) {
      const float corr = dot / denom;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
  }

  out.confidence = constrain(bestCorr, 0.0f, 1.0f);
  if (bestLag > 0 && out.confidence >= 0.42f) {
    const float periodSec = static_cast<float>(bestLag) * kDtSec;
    out.rateBpm = 60.0f / periodSec;
    out.hasRate = true;
    out.breathingStatus = "detected";
  } else {
    out.breathingStatus = "uncertain";
  }
  return out;
}

void serveInfo() {
  char body[224];
  snprintf(body, sizeof(body),
           "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"role\":\"sense\","
           "\"profile\":\"maker\",\"sensor\":\"wifi_csi\",\"claimed\":%s,\"pairing\":%s}",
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
    stopWifiCsi();
    if (mdnsActive) {
      MDNS.end();
      mdnsActive = false;
    }
    infoServer.stop();
    probeUdp.stop();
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

  probeUdp.begin(kProbeUdpPort);
  startWifiCsi();
  infoServer.begin();
  if (MDNS.begin(kNodeId)) {
    mdnsActive = true;
    if (MDNS.addService("cunea-node", "tcp", kInfoPort)) {
      MDNS.addServiceTxt("cunea-node", "tcp", "v", "0.1");
      MDNS.addServiceTxt("cunea-node", "tcp", "id", kNodeId);
      MDNS.addServiceTxt("cunea-node", "tcp", "role", "sense");
      MDNS.addServiceTxt("cunea-node", "tcp", "profile", "maker");
      MDNS.addServiceTxt("cunea-node", "tcp", "sensor", "wifi_csi");
      return;
    }
  }
  Serial.println("CNP mDNS advertisement failed");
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
  pairing = false;  // A further attempt requires another 2-second hold.
  if (!storageReady || !isToken(kClaimCode)) {
    Serial.println("Claim requires credential storage and a valid 43-char claim code");
    return;
  }
  char body[160];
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
  Serial.println("Claimed by Cunea Core");
}

void sendTelemetry(uint64_t now) {
  const RadarEstimate est = computeRadarEstimate();
  char rateField[16] = "null";
  if (est.hasRate) {
    snprintf(rateField, sizeof(rateField), "%.1f", est.rateBpm);
  }

  char body[640];
  const int length = snprintf(
      body, sizeof(body),
      "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%lu,"
      "\"type\":\"sense.csi_radar.sample\",\"tier\":\"semantic_only\",\"observed_at\":null,"
      "\"uptime_ms\":%llu,\"data\":{\"sensor_kind\":\"wifi_csi\",\"presence\":%s,"
      "\"motion_level\":\"%s\",\"mmwave_breathing\":{\"status\":\"%s\",\"rate_bpm\":%s,"
      "\"confidence\":%.2f,\"band_hz\":[%.2f,%.2f]},\"csi_packets_per_sec\":%.1f,"
      "\"rssi_dbm\":%d}}",
      kNodeId, bootId, static_cast<unsigned long>(++sequence),
      static_cast<unsigned long long>(now), est.presence ? "true" : "false",
      est.motionLevel, est.breathingStatus, rateField, est.confidence,
      kBandLowHz, kBandHighHz, est.packetsPerSec, est.rssiDbm);

  if (length < 0 || static_cast<size_t>(length) >= sizeof(body)) {
    Serial.println("Could not encode CSI radar telemetry");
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

  if (!validNodeId() || kWifiSsid[0] == '\0') {
    Serial.println("Set a valid node ID and Wi-Fi SSID in your local sketch copy");
    return;
  }
  originValid = configureOrigin();
  if (!originValid || (useTls && (kCoreCaPem[0] == '\0' || kNtpServer[0] == '\0'))) {
    Serial.println("Set a valid Core origin and, for HTTPS, provision a CA and NTP server");
  }
  if (!useTls && originValid) {
    Serial.println("Plaintext HTTP enabled for isolated lab bench only");
  }

  loadCredentials();
  infoServer.on(kInfoPath, HTTP_GET, serveInfo);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // Disable modem sleep so 20 Hz CSI reception stays deterministic
  WiFi.setAutoReconnect(true);
  WiFi.begin(kWifiSsid, kWifiPassword);
}

void loop() {
  updateConnectivity();
  const uint64_t now = uptimeMs();
  updateButton(now);

  if (lanOnline) {
    sendCsiProbe(now);
    processCsiBuffer(now);
    infoServer.handleClient();
  }

  if (transportReady()) {
    if (pairing && telemetryToken.isEmpty()) {
      claimNode();
    } else if (!telemetryPaused && !telemetryToken.isEmpty() &&
               now - lastTelemetryAt >= kTelemetryIntervalMs) {
      lastTelemetryAt = now;
      sendTelemetry(now);
    }
  }

  delay(2);
}
