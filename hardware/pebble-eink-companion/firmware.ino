// Cunea Pebble E-Ink Bedside Companion — CNP v0.1 Reference Firmware
// Target: ESP32-S3 (Arduino-ESP32 3.x) + 2.9" SPI E-Ink + EC11 Rotary Encoder + Piezo/Haptic
//
// Zero external libraries required by default: uses Arduino-ESP32 core libraries plus a built-in
// 1-bit SPI e-ink framebuffer driver (SSD1680-compatible 296x128) with serial mirror.
// Uncomment `#define CUNEA_USE_GXEPD2` below to render via GxEPD2_BW + Adafruit_GFX instead.

// #define CUNEA_USE_GXEPD2

#include <Arduino.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <NetworkClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <SPI.h>
#include <WebServer.h>
#include <WiFi.h>
#include <Wire.h>
#include <esp_timer.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef CUNEA_USE_GXEPD2
#include <GxEPD2_BW.h>
#ifndef CUNEA_GXEPD2_PANEL
#define CUNEA_GXEPD2_PANEL GxEPD2_290_BS
#endif
#endif

namespace {

// -----------------------------------------------------------------------------
// Commissioning defaults (populate in a private local copy; never commit secrets)
// -----------------------------------------------------------------------------
constexpr char kNodeId[] = "pebble-01";
constexpr char kNodeName[] = "Cunea Pebble Companion";
constexpr char kNodeRoom[] = "Bedroom";
constexpr char kFirmwareVersion[] = "cunea-pebble-0.1.0";
constexpr char kWifiSsid[] = "";
constexpr char kWifiPassword[] = "";
constexpr char kDefaultHubOrigin[] = "http://cunea.example:4310";  // Overridden by mDNS or NVS
constexpr char kHubCaPem[] = "";                                   // Required when using https://
constexpr char kNtpServer[] = "";                                  // Local NTP for TLS verification
constexpr char kPairCode[] = "";                                   // 6-digit Hub pairing code
constexpr char kPairSecret[] = "";                                 // Optional 43-char pairing secret
constexpr bool kAllowPlaintextHttp = true;                         // Local LAN maker profile

// -----------------------------------------------------------------------------
// Reference ESP32-S3 DevKitC-1 Pinout (matches hardware/pebble-eink-companion/README.md)
// -----------------------------------------------------------------------------
#if CONFIG_IDF_TARGET_ESP32S3
constexpr int kSpiSck = 12;
constexpr int kSpiMosi = 11;
constexpr int kSpiMiso = 13;

constexpr int kEpdCs = 10;
constexpr int kEpdDc = 14;
constexpr int kEpdReset = 15;
constexpr int kEpdBusy = 16;

constexpr int kHapticSda = 8;
constexpr int kHapticScl = 17;

constexpr int kEncoderA = 1;
constexpr int kEncoderB = 2;
constexpr int kEncoderSw = 4;
constexpr int kStatusLed = 21;
constexpr int kBuzzerPin = 18;  // Passive piezo buzzer (free GPIO on ESP32-S3 DevKitC-1)
#else
#error "Select an ESP32-S3 board (for example ESP32S3 Dev Module)."
#endif

// -----------------------------------------------------------------------------
// Timing, Protocol & Hardware Constants
// -----------------------------------------------------------------------------
constexpr char kInfoPath[] = "/api/cnp/v0/info";
constexpr uint16_t kInfoPort = 8080;
constexpr uint16_t kDefaultHubPort = 4310;
constexpr size_t kTokenLength = 43;
constexpr time_t kEarliestClock = 1704067200;  // 2024-01-01 UTC

constexpr uint32_t kPollIntervalMs = 3000;          // Poll Hub every 3 seconds
constexpr uint32_t kDisconnectTimeoutMs = 20000;    // Independent 20-second link-loss alarm
constexpr uint32_t kMdnsRetryIntervalMs = 15000;    // Re-discover Hub if offline
constexpr uint32_t kDebounceMs = 28;
constexpr uint32_t kPairHoldMs = 5000;              // Hold rotary switch 5s to claim/pair
constexpr uint32_t kStatusBannerHoldMs = 4500;
constexpr uint32_t kFullRefreshEvery = 15;          // Full e-ink clear every N partial updates
constexpr uint32_t kEpdBusyTimeoutMs = 4000;
constexpr uint8_t kDrv2605Address = 0x5A;

// 2.9" E-Ink landscape dimensions (296 x 128)
constexpr uint16_t kDisplayWidth = 296;
constexpr uint16_t kDisplayHeight = 128;

enum class RotaryMode : uint8_t {
  kStatus = 0,
  kPause15m = 1,
  kSootheBrown = 2,
  kMuteBuzzer = 3,
  kCount = 4,
};

struct NurseryState {
  bool valid = false;
  char roomName[24] = "Nursery";
  char cameraStatus[16] = "unknown";
  char position[16] = "--";
  bool hasBreathing = false;
  float breathingBpm = 0.0f;
  char breathingState[20] = "idle";
  bool hasTemp = false;
  float tempC = 0.0f;
  bool hasHumidity = false;
  float humidityPct = 0.0f;
  bool alertsPaused = false;
  bool hasAlert = false;
  char alertKind[16] = "";
  char alertMessage[48] = "";
  bool postureValid = false;
  bool airGapped = true;
  uint64_t externalCloudBytes = 0;
  bool auditChainValid = true;
};

// -----------------------------------------------------------------------------
// Compact 5x7 ASCII Font (characters 0x20..0x5F; lowercase folded to uppercase)
// -----------------------------------------------------------------------------
constexpr uint8_t kFont5x7[][5] = {
    {0x00, 0x00, 0x00, 0x00, 0x00},  // ' '
    {0x00, 0x00, 0x5F, 0x00, 0x00},  // '!'
    {0x00, 0x07, 0x00, 0x07, 0x00},  // '"'
    {0x14, 0x7F, 0x14, 0x7F, 0x14},  // '#'
    {0x24, 0x2A, 0x7F, 0x2A, 0x12},  // '$'
    {0x23, 0x13, 0x08, 0x64, 0x62},  // '%'
    {0x36, 0x49, 0x55, 0x22, 0x50},  // '&'
    {0x00, 0x05, 0x03, 0x00, 0x00},  // '''
    {0x00, 0x1C, 0x22, 0x41, 0x00},  // '('
    {0x00, 0x41, 0x22, 0x1C, 0x00},  // ')'
    {0x14, 0x08, 0x3E, 0x08, 0x14},  // '*'
    {0x08, 0x08, 0x3E, 0x08, 0x08},  // '+'
    {0x00, 0x50, 0x30, 0x00, 0x00},  // ','
    {0x08, 0x08, 0x08, 0x08, 0x08},  // '-'
    {0x00, 0x60, 0x60, 0x00, 0x00},  // '.'
    {0x20, 0x10, 0x08, 0x04, 0x02},  // '/'
    {0x3E, 0x51, 0x49, 0x45, 0x3E},  // '0'
    {0x00, 0x42, 0x7F, 0x40, 0x00},  // '1'
    {0x42, 0x61, 0x51, 0x49, 0x46},  // '2'
    {0x21, 0x41, 0x45, 0x4B, 0x31},  // '3'
    {0x18, 0x14, 0x12, 0x7F, 0x10},  // '4'
    {0x27, 0x45, 0x45, 0x45, 0x39},  // '5'
    {0x3C, 0x4A, 0x49, 0x49, 0x30},  // '6'
    {0x01, 0x71, 0x09, 0x05, 0x03},  // '7'
    {0x36, 0x49, 0x49, 0x49, 0x36},  // '8'
    {0x06, 0x49, 0x49, 0x29, 0x1E},  // '9'
    {0x00, 0x36, 0x36, 0x00, 0x00},  // ':'
    {0x00, 0x56, 0x36, 0x00, 0x00},  // ';'
    {0x08, 0x14, 0x22, 0x41, 0x00},  // '<'
    {0x14, 0x14, 0x14, 0x14, 0x14},  // '='
    {0x00, 0x41, 0x22, 0x14, 0x08},  // '>'
    {0x02, 0x01, 0x51, 0x09, 0x06},  // '?'
    {0x32, 0x49, 0x79, 0x41, 0x3E},  // '@'
    {0x7E, 0x11, 0x11, 0x11, 0x7E},  // 'A'
    {0x7F, 0x49, 0x49, 0x49, 0x36},  // 'B'
    {0x3E, 0x41, 0x41, 0x41, 0x22},  // 'C'
    {0x7F, 0x41, 0x41, 0x22, 0x1C},  // 'D'
    {0x7F, 0x49, 0x49, 0x49, 0x41},  // 'E'
    {0x7F, 0x09, 0x09, 0x09, 0x01},  // 'F'
    {0x3E, 0x41, 0x49, 0x49, 0x7A},  // 'G'
    {0x7F, 0x08, 0x08, 0x08, 0x7F},  // 'H'
    {0x00, 0x41, 0x7F, 0x41, 0x00},  // 'I'
    {0x20, 0x40, 0x41, 0x3F, 0x01},  // 'J'
    {0x7F, 0x08, 0x14, 0x22, 0x41},  // 'K'
    {0x7F, 0x40, 0x40, 0x40, 0x40},  // 'L'
    {0x7F, 0x02, 0x0C, 0x02, 0x7F},  // 'M'
    {0x7F, 0x04, 0x08, 0x10, 0x7F},  // 'N'
    {0x3E, 0x41, 0x41, 0x41, 0x3E},  // 'O'
    {0x7F, 0x09, 0x09, 0x09, 0x06},  // 'P'
    {0x3E, 0x41, 0x51, 0x21, 0x5E},  // 'Q'
    {0x7F, 0x09, 0x19, 0x29, 0x46},  // 'R'
    {0x46, 0x49, 0x49, 0x49, 0x31},  // 'S'
    {0x01, 0x01, 0x7F, 0x01, 0x01},  // 'T'
    {0x3F, 0x40, 0x40, 0x40, 0x3F},  // 'U'
    {0x1F, 0x20, 0x40, 0x20, 0x1F},  // 'V'
    {0x3F, 0x40, 0x38, 0x40, 0x3F},  // 'W'
    {0x63, 0x14, 0x08, 0x14, 0x63},  // 'X'
    {0x07, 0x08, 0x70, 0x08, 0x07},  // 'Y'
    {0x61, 0x51, 0x49, 0x45, 0x43},  // 'Z'
    {0x00, 0x7F, 0x41, 0x41, 0x00},  // '['
    {0x02, 0x04, 0x08, 0x10, 0x20},  // '\'
    {0x00, 0x41, 0x41, 0x7F, 0x00},  // ']'
    {0x04, 0x02, 0x01, 0x02, 0x04},  // '^'
    {0x40, 0x40, 0x40, 0x40, 0x40},  // '_'
};

// -----------------------------------------------------------------------------
// Abstract 2.9" E-Ink Display Driver (GxEPD2 optional + zero-dependency SPI fallback)
// -----------------------------------------------------------------------------
class PebbleDisplay {
 public:
  void begin() {
    SPI.begin(kSpiSck, kSpiMiso, kSpiMosi, kEpdCs);
#ifdef CUNEA_USE_GXEPD2
    epd_.init(115200, true, 2, false);
    epd_.setRotation(1);
    epd_.setTextWrap(false);
    epd_.fillScreen(GxEPD_WHITE);
    epd_.display(false);
#else
    pinMode(kEpdCs, OUTPUT);
    pinMode(kEpdDc, OUTPUT);
    pinMode(kEpdReset, OUTPUT);
    pinMode(kEpdBusy, INPUT);
    digitalWrite(kEpdCs, HIGH);
    digitalWrite(kEpdDc, HIGH);
    digitalWrite(kEpdReset, HIGH);
    hardwareReset();
    initPanel();
    clear(false);
    flush(true);
#endif
  }

  void clear(bool inverted) {
#ifdef CUNEA_USE_GXEPD2
    epd_.fillScreen(inverted ? GxEPD_BLACK : GxEPD_WHITE);
#else
    memset(framebuffer_, inverted ? 0x00 : 0xFF, sizeof(framebuffer_));
#endif
  }

  void drawPixel(int16_t x, int16_t y, bool black) {
    if (x < 0 || y < 0 || x >= static_cast<int16_t>(kDisplayWidth) ||
        y >= static_cast<int16_t>(kDisplayHeight)) {
      return;
    }
#ifdef CUNEA_USE_GXEPD2
    epd_.drawPixel(x, y, black ? GxEPD_BLACK : GxEPD_WHITE);
#else
    // Map landscape (296x128) into native portrait RAM (128x296, 16 bytes/row).
    const uint16_t px = static_cast<uint16_t>(kDisplayHeight - 1 - y);
    const uint16_t py = static_cast<uint16_t>(x);
    const size_t byteIdx = static_cast<size_t>(py) * (kDisplayHeight / 8) + (px >> 3);
    const uint8_t mask = static_cast<uint8_t>(0x80u >> (px & 7));
    if (black) {
      framebuffer_[byteIdx] &= static_cast<uint8_t>(~mask);
    } else {
      framebuffer_[byteIdx] |= mask;
    }
#endif
  }

  void fillRect(int16_t x, int16_t y, int16_t w, int16_t h, bool black) {
#ifdef CUNEA_USE_GXEPD2
    epd_.fillRect(x, y, w, h, black ? GxEPD_BLACK : GxEPD_WHITE);
#else
    for (int16_t yy = y; yy < y + h; ++yy) {
      for (int16_t xx = x; xx < x + w; ++xx) {
        drawPixel(xx, yy, black);
      }
    }
#endif
  }

  void drawHLine(int16_t x, int16_t y, int16_t w, bool black) {
    fillRect(x, y, w, 1, black);
  }

  void drawVLine(int16_t x, int16_t y, int16_t h, bool black) {
    fillRect(x, y, 1, h, black);
  }

  void drawRect(int16_t x, int16_t y, int16_t w, int16_t h, bool black) {
    drawHLine(x, y, w, black);
    drawHLine(x, y + h - 1, w, black);
    drawVLine(x, y, h, black);
    drawVLine(x + w - 1, y, h, black);
  }

  void drawText(int16_t x, int16_t y, const char *text, uint8_t scale, bool black) {
    if (!text || scale == 0) {
      return;
    }
    int16_t cursorX = x;
    while (*text != '\0') {
      char c = *text++;
      if (c >= 'a' && c <= 'z') {
        c = static_cast<char>(c - ('a' - 'A'));
      }
      if (c < 0x20 || c > 0x5F) {
        c = '?';
      }
      const uint8_t *glyph = kFont5x7[static_cast<size_t>(c - 0x20)];
      for (int16_t col = 0; col < 5; ++col) {
        const uint8_t bits = glyph[col];
        for (int16_t row = 0; row < 7; ++row) {
          if (bits & (1u << row)) {
            fillRect(cursorX + col * scale, y + row * scale, scale, scale, black);
          }
        }
      }
      cursorX += static_cast<int16_t>(6 * scale);
      if (cursorX >= static_cast<int16_t>(kDisplayWidth)) {
        break;
      }
    }
  }

  void flush(bool forceFullRefresh) {
    const bool doFull = forceFullRefresh || (partialCount_ >= kFullRefreshEvery);
    partialCount_ = doFull ? 0 : (partialCount_ + 1);
#ifdef CUNEA_USE_GXEPD2
    epd_.display(!doFull);
#else
    writeRamAndRefresh(doFull);
#endif
  }

 private:
#ifdef CUNEA_USE_GXEPD2
  GxEPD2_BW<CUNEA_GXEPD2_PANEL, CUNEA_GXEPD2_PANEL::HEIGHT> epd_{
      CUNEA_GXEPD2_PANEL(kEpdCs, kEpdDc, kEpdReset, kEpdBusy)};
#else
  // 296 * 128 / 8 = 4736 bytes (1 bit per pixel, 1 = white, 0 = black)
  uint8_t framebuffer_[(kDisplayWidth * kDisplayHeight) / 8] = {};

  void sendCommand(uint8_t cmd) {
    SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
    digitalWrite(kEpdDc, LOW);
    digitalWrite(kEpdCs, LOW);
    SPI.transfer(cmd);
    digitalWrite(kEpdCs, HIGH);
    SPI.endTransaction();
  }

  void sendData(uint8_t data) {
    SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
    digitalWrite(kEpdDc, HIGH);
    digitalWrite(kEpdCs, LOW);
    SPI.transfer(data);
    digitalWrite(kEpdCs, HIGH);
    SPI.endTransaction();
  }

  void sendBuffer(const uint8_t *buf, size_t len) {
    SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
    digitalWrite(kEpdDc, HIGH);
    digitalWrite(kEpdCs, LOW);
    for (size_t i = 0; i < len; ++i) {
      SPI.transfer(buf[i]);
    }
    digitalWrite(kEpdCs, HIGH);
    SPI.endTransaction();
  }

  bool waitBusy() {
    const uint64_t start = static_cast<uint64_t>(esp_timer_get_time()) / 1000;
    while (digitalRead(kEpdBusy) == HIGH) {
      if ((static_cast<uint64_t>(esp_timer_get_time()) / 1000) - start >= kEpdBusyTimeoutMs) {
        return false;
      }
      delay(5);
    }
    return true;
  }

  void hardwareReset() {
    digitalWrite(kEpdReset, LOW);
    delay(12);
    digitalWrite(kEpdReset, HIGH);
    delay(12);
    waitBusy();
  }

  // SSD1680-compatible 2.9" (128x296) panel initialization.
  void initPanel() {
    sendCommand(0x12);  // SWRESET
    waitBusy();

    sendCommand(0x01);  // Driver output control (296 gates)
    sendData(0x27);
    sendData(0x01);
    sendData(0x00);

    sendCommand(0x11);  // Data entry mode: X inc, Y inc
    sendData(0x03);

    sendCommand(0x44);  // Set RAM X start/end (0..15 -> 128 px)
    sendData(0x00);
    sendData(0x0F);

    sendCommand(0x45);  // Set RAM Y start/end (0..295 -> 296 px)
    sendData(0x00);
    sendData(0x00);
    sendData(0x27);
    sendData(0x01);

    sendCommand(0x3C);  // Border waveform
    sendData(0x05);

    sendCommand(0x18);  // Internal temperature sensor
    sendData(0x80);
  }

  void writeRamAndRefresh(bool fullRefresh) {
    sendCommand(0x4E);  // Set RAM X counter
    sendData(0x00);
    sendCommand(0x4F);  // Set RAM Y counter
    sendData(0x00);
    sendData(0x00);

    sendCommand(0x24);  // Write BW RAM
    sendBuffer(framebuffer_, sizeof(framebuffer_));

    sendCommand(0x22);  // Display Update Control 2
    sendData(fullRefresh ? 0xF7 : 0xFF);
    sendCommand(0x20);  // Master Activation
    waitBusy();
  }
#endif

  uint32_t partialCount_ = 0;
};

// -----------------------------------------------------------------------------
// Global State
// -----------------------------------------------------------------------------
PebbleDisplay display;
WebServer infoServer(kInfoPort);
Preferences preferences;

String hubOrigin;
String nodeUuid;
String authToken;
bool storageReady = false;
bool useTls = false;
bool originValid = false;
bool lanOnline = false;
bool everConnectedWifi = false;
bool mdnsActive = false;
bool clockRequested = false;
bool hapticPresent = false;
bool pairingRequested = false;
bool buzzerMuted = false;

NurseryState nurseryState;
RotaryMode selectedMode = RotaryMode::kStatus;
bool displayDirty = true;
bool forceFullRefreshNext = true;

uint64_t bootAtMs = 0;
uint64_t lastPollAtMs = 0;
uint64_t lastHubContactMs = 0;
uint64_t lastMdnsSearchMs = 0;
uint64_t bannerExpiresAtMs = 0;
char statusBanner[40] = "";

// Independent 20-second disconnect watchdog state
bool disconnectAlarmActive = false;
bool disconnectAlarmSilenced = false;
char disconnectReason[28] = "WAITING FOR HUB";
uint64_t lastDisconnectRenderMs = 0;
uint64_t lastSosStepMs = 0;
uint8_t sosStepIdx = 0;
bool sosToneOn = false;

// Nursery active alert buzzer tracking
char lastAlertAckMsg[48] = "";
bool alertBeepSilenced = false;
uint64_t lastAlertCueMs = 0;

// EC11 quadrature + push switch state
uint8_t encPrevState = 0;
int8_t encQuarterSteps = 0;
int rawSwitch = HIGH;
int stableSwitch = HIGH;
bool switchHoldHandled = false;
uint64_t switchChangedAtMs = 0;
uint64_t switchPressedAtMs = 0;

// -----------------------------------------------------------------------------
// Utilities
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

bool transportReady() {
  return lanOnline && originValid &&
         (!useTls || (kHubCaPem[0] != '\0' && time(nullptr) >= kEarliestClock));
}

void setBanner(const char *msg, uint64_t now) {
  snprintf(statusBanner, sizeof(statusBanner), "%s", msg);
  bannerExpiresAtMs = now + kStatusBannerHoldMs;
  displayDirty = true;
}

// -----------------------------------------------------------------------------
// Haptics (optional DRV2605L over I2C) & Piezo Buzzer
// -----------------------------------------------------------------------------
void initHaptics() {
  Wire.begin(kHapticSda, kHapticScl, 100000);
  Wire.beginTransmission(kDrv2605Address);
  if (Wire.endTransmission() != 0) {
    hapticPresent = false;
    return;
  }
  // Exit standby, select internal trigger mode, ERM library 1.
  Wire.beginTransmission(kDrv2605Address);
  Wire.write(0x01);  // MODE
  Wire.write(0x00);  // Internal trigger
  Wire.endTransmission();

  Wire.beginTransmission(kDrv2605Address);
  Wire.write(0x03);  // LIBSEL
  Wire.write(0x01);  // Library A (ERM)
  Wire.endTransmission();

  hapticPresent = true;
  Serial.println("DRV2605L haptic driver detected");
}

void triggerHapticEffect(uint8_t effectId) {
  if (!hapticPresent) {
    return;
  }
  Wire.beginTransmission(kDrv2605Address);
  Wire.write(0x04);  // Waveform sequence slot 1
  Wire.write(effectId);
  Wire.write(0x00);  // End of sequence
  Wire.endTransmission();

  Wire.beginTransmission(kDrv2605Address);
  Wire.write(0x0C);  // GO register
  Wire.write(0x01);
  Wire.endTransmission();
}

void stopAudioAlarm() {
  noTone(kBuzzerPin);
  sosToneOn = false;
  digitalWrite(kStatusLed, LOW);
}

void playClickTone(uint16_t freqHz, uint16_t durationMs) {
  triggerHapticEffect(1);  // Strong click
  if (buzzerMuted) {
    return;
  }
  tone(kBuzzerPin, freqHz, durationMs);
}

// Non-blocking SOS cadence (... --- ...) for independent 20-second disconnect alarm.
void updateDisconnectSos(uint64_t now) {
  if (!disconnectAlarmActive || disconnectAlarmSilenced) {
    if (sosToneOn) {
      stopAudioAlarm();
    }
    return;
  }

  // Alternating tone-on / gap durations in milliseconds: S (3 short), O (3 long), S (3 short), pause.
  static constexpr uint16_t kSosPatternMs[] = {
      140, 120, 140, 120, 140, 280,  // ...
      380, 140, 380, 140, 380, 280,  // ---
      140, 120, 140, 120, 140, 1800  // ... + pause
  };
  constexpr size_t kSosLen = sizeof(kSosPatternMs) / sizeof(kSosPatternMs[0]);

  if (lastSosStepMs != 0 && now - lastSosStepMs < kSosPatternMs[sosStepIdx]) {
    return;
  }
  lastSosStepMs = now;
  const bool shouldSound = (sosStepIdx % 2) == 0;
  if (shouldSound) {
    tone(kBuzzerPin, 2650);
    digitalWrite(kStatusLed, HIGH);
    triggerHapticEffect(47);  // Buzz alert
    sosToneOn = true;
  } else {
    noTone(kBuzzerPin);
    digitalWrite(kStatusLed, LOW);
    sosToneOn = false;
  }
  sosStepIdx = static_cast<uint8_t>((sosStepIdx + 1) % kSosLen);
}

void updateNurseryAlertCue(uint64_t now) {
  if (disconnectAlarmActive || !nurseryState.hasAlert || alertBeepSilenced || buzzerMuted) {
    return;
  }
  if (now - lastAlertCueMs >= 6000) {
    lastAlertCueMs = now;
    digitalWrite(kStatusLed, HIGH);
    triggerHapticEffect(14);  // Strong buzz
    tone(kBuzzerPin, 1960, 220);
    delay(25);
    digitalWrite(kStatusLed, LOW);
  }
}

// -----------------------------------------------------------------------------
// NVS Credential & Hub Storage
// -----------------------------------------------------------------------------
void loadStorage() {
  storageReady = preferences.begin("cnp-pebble", false);
  if (!storageReady) {
    Serial.println("Could not open NVS storage");
    return;
  }
  const String savedOrigin = preferences.getString("hub_origin", "");
  if (!savedOrigin.isEmpty() && configureOrigin(savedOrigin)) {
    Serial.printf("Loaded Hub origin from NVS: %s\n", hubOrigin.c_str());
  } else {
    configureOrigin(kDefaultHubOrigin);
  }

  const String savedToken = preferences.getString("token", "");
  if (isToken(savedToken)) {
    authToken = savedToken;
    nodeUuid = preferences.getString("node_uuid", "");
    Serial.println("Loaded CNP companion token from NVS");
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

// -----------------------------------------------------------------------------
// Minimal Zero-Dependency JSON Parsing Helpers
// -----------------------------------------------------------------------------
int findJsonValueStart(const String &json, const char *key, int fromIndex = 0) {
  const String needle = String("\"") + key + "\"";
  int idx = json.indexOf(needle, fromIndex);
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
      return p;
    }
    idx = json.indexOf(needle, idx + 1);
  }
  return -1;
}

bool extractJsonString(const String &json, const char *key, char *out, size_t outSize,
                       int fromIndex = 0) {
  const int start = findJsonValueStart(json, key, fromIndex);
  if (start < 0 || start >= static_cast<int>(json.length()) || json[start] != '"') {
    return false;
  }
  size_t w = 0;
  for (int i = start + 1; i < static_cast<int>(json.length()) && w + 1 < outSize; ++i) {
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
  out[w] = '\0';
  return false;
}

bool extractJsonFloat(const String &json, const char *key, float *out, int fromIndex = 0) {
  const int start = findJsonValueStart(json, key, fromIndex);
  if (start < 0 || start >= static_cast<int>(json.length())) {
    return false;
  }
  const char first = json[start];
  if (!(first == '-' || (first >= '0' && first <= '9'))) {
    return false;
  }
  char *endPtr = nullptr;
  const float val = strtof(json.c_str() + start, &endPtr);
  if (endPtr == json.c_str() + start) {
    return false;
  }
  *out = val;
  return true;
}

bool extractJsonUint64(const String &json, const char *key, uint64_t *out, int fromIndex = 0) {
  const int start = findJsonValueStart(json, key, fromIndex);
  if (start < 0 || start >= static_cast<int>(json.length())) {
    return false;
  }
  if (json[start] < '0' || json[start] > '9') {
    return false;
  }
  char *endPtr = nullptr;
  const unsigned long long val = strtoull(json.c_str() + start, &endPtr, 10);
  if (endPtr == json.c_str() + start) {
    return false;
  }
  *out = static_cast<uint64_t>(val);
  return true;
}

bool extractJsonBool(const String &json, const char *key, bool *out, int fromIndex = 0) {
  const int start = findJsonValueStart(json, key, fromIndex);
  if (start < 0) {
    return false;
  }
  if (json.startsWith("true", start)) {
    *out = true;
    return true;
  }
  if (json.startsWith("false", start)) {
    *out = false;
    return true;
  }
  return false;
}

bool extractJsonIsNull(const String &json, const char *key, int fromIndex = 0) {
  const int start = findJsonValueStart(json, key, fromIndex);
  return start < 0 || json.startsWith("null", start);
}

// -----------------------------------------------------------------------------
// HTTP Transport & CNP v0.1 API Client
// -----------------------------------------------------------------------------
int httpRequest(const char *method, const char *path, const char *jsonBody, String *responseBody) {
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
  if (!authToken.isEmpty()) {
    http.addHeader("Authorization", String("Bearer ") + authToken);
  }
  if (jsonBody != nullptr) {
    http.addHeader("Content-Type", "application/json");
  }

  int status = -1;
  if (strcmp(method, "GET") == 0) {
    status = http.GET();
  } else {
    status = http.POST(jsonBody ? jsonBody : "{}");
  }

  if (responseBody && status > 0) {
    *responseBody = http.getString();
  }
  http.end();
  return status;
}

bool discoverHubViaMdns(uint64_t now) {
  if (!lanOnline || !mdnsActive) {
    return false;
  }
  lastMdnsSearchMs = now;
  int found = MDNS.queryService("cunea", "tcp");
  if (found <= 0) {
    found = MDNS.queryService("cunea-node", "tcp");
  }
  if (found <= 0) {
    return false;
  }
  const IPAddress ip = MDNS.address(0);
  const uint16_t port = MDNS.port(0) ? MDNS.port(0) : kDefaultHubPort;
  if (ip == IPAddress(0, 0, 0, 0)) {
    return false;
  }
  const String discovered = String("http://") + ip.toString() + ":" + String(port);
  if (discovered != hubOrigin) {
    Serial.printf("Discovered Cunea Hub via mDNS: %s\n", discovered.c_str());
    saveHubOrigin(discovered);
  }
  return true;
}

bool claimCompanionNode(uint64_t now) {
  pairingRequested = false;
  if (strlen(kPairCode) != 6) {
    setBanner("SET 6-DIGIT PAIR CODE", now);
    Serial.println("CNP claim skipped: configure 6-digit kPairCode in local sketch");
    return false;
  }

  char addressBuf[64];
  snprintf(addressBuf, sizeof(addressBuf), "%s.local:%u", kNodeId,
           static_cast<unsigned>(kInfoPort));

  char body[420];
  int len = 0;
  if (isToken(kPairSecret)) {
    len = snprintf(
        body, sizeof(body),
        "{\"code\":\"%s\",\"secret\":\"%s\",\"name\":\"%s\",\"role\":\"companion\","
        "\"room\":\"%s\",\"capabilities\":[\"haptics\",\"button\"],"
        "\"dataTier\":\"semantic_only\",\"firmware\":\"%s\",\"address\":\"%s\"}",
        kPairCode, kPairSecret, kNodeName, kNodeRoom, kFirmwareVersion, addressBuf);
  } else {
    len = snprintf(
        body, sizeof(body),
        "{\"code\":\"%s\",\"name\":\"%s\",\"role\":\"companion\","
        "\"room\":\"%s\",\"capabilities\":[\"haptics\",\"button\"],"
        "\"dataTier\":\"semantic_only\",\"firmware\":\"%s\",\"address\":\"%s\"}",
        kPairCode, kNodeName, kNodeRoom, kFirmwareVersion, addressBuf);
  }
  if (len < 0 || static_cast<size_t>(len) >= sizeof(body)) {
    return false;
  }

  String reply;
  const int status = httpRequest("POST", "/api/nodes/claim", body, &reply);
  if (status != 200 && status != 201) {
    Serial.printf("CNP claim failed (HTTP %d)\n", status);
    setBanner("PAIRING FAILED", now);
    return false;
  }

  char tokenBuf[64] = {};
  char uuidBuf[48] = {};
  if (!extractJsonString(reply, "token", tokenBuf, sizeof(tokenBuf)) || !isToken(tokenBuf)) {
    Serial.println("CNP claim reply missing valid 43-char token");
    setBanner("INVALID CLAIM TOKEN", now);
    return false;
  }
  extractJsonString(reply, "id", uuidBuf, sizeof(uuidBuf));

  if (!saveClaimCredentials(uuidBuf, tokenBuf)) {
    setBanner("NVS SAVE FAILED", now);
    return false;
  }

  Serial.printf("Claimed companion node %s\n", uuidBuf[0] ? uuidBuf : kNodeId);
  playClickTone(1760, 120);
  setBanner("PAIRED WITH HUB", now);
  lastHubContactMs = now;
  return true;
}

void parseSnapshotJson(const String &body) {
  NurseryState next = nurseryState;
  next.valid = true;

  // Camera status and room name
  extractJsonString(body, "status", next.cameraStatus, sizeof(next.cameraStatus));
  const int liveCamIdx = body.indexOf("\"liveCamera\"");
  if (liveCamIdx >= 0) {
    extractJsonString(body, "name", next.roomName, sizeof(next.roomName), liveCamIdx);
  }

  // Baby position ("Back", "Side", "Tummy", "Can't tell")
  const int readingIdx = body.indexOf("\"reading\"");
  if (readingIdx >= 0 && !extractJsonIsNull(body, "reading")) {
    if (!extractJsonString(body, "position", next.position, sizeof(next.position), readingIdx)) {
      snprintf(next.position, sizeof(next.position), "--");
    }
  } else {
    snprintf(next.position, sizeof(next.position), "--");
  }

  // Breathing BPM & state
  const int breathIdx = body.indexOf("\"breathing\"");
  if (breathIdx >= 0) {
    next.hasBreathing =
        extractJsonFloat(body, "breathsPerMinute", &next.breathingBpm, breathIdx);
    extractJsonString(body, "state", next.breathingState, sizeof(next.breathingState), breathIdx);
  } else {
    next.hasBreathing = false;
  }

  // Room temperature & humidity
  const int climateIdx = body.indexOf("\"climate\"");
  if (climateIdx >= 0 && !extractJsonIsNull(body, "climate")) {
    next.hasTemp = extractJsonFloat(body, "tempC", &next.tempC, climateIdx);
    if (!next.hasTemp) {
      float tempF = 0.0f;
      if (extractJsonFloat(body, "tempF", &tempF, climateIdx)) {
        next.tempC = (tempF - 32.0f) * 5.0f / 9.0f;
        next.hasTemp = true;
      }
    }
    next.hasHumidity = extractJsonFloat(body, "humidityPct", &next.humidityPct, climateIdx);
  } else {
    next.hasTemp = false;
    next.hasHumidity = false;
  }

  // Parent alert pause status
  next.alertsPaused = !extractJsonIsNull(body, "parentPausedUntil");

  // Most recent alert event (if events array is non-empty)
  const int eventsIdx = findJsonValueStart(body, "events");
  next.hasAlert = false;
  next.alertKind[0] = '\0';
  next.alertMessage[0] = '\0';
  if (eventsIdx >= 0 && eventsIdx + 1 < static_cast<int>(body.length()) &&
      body[eventsIdx] == '[' && body[eventsIdx + 1] != ']') {
    const int msgIdx = findJsonValueStart(body, "message", eventsIdx);
    const int closeBracket = body.indexOf(']', eventsIdx);
    if (msgIdx > eventsIdx && (closeBracket < 0 || msgIdx < closeBracket)) {
      extractJsonString(body, "kind", next.alertKind, sizeof(next.alertKind), eventsIdx);
      extractJsonString(body, "message", next.alertMessage, sizeof(next.alertMessage), eventsIdx);
      if (strcmp(next.alertKind, "checkin") != 0 && next.alertMessage[0] != '\0') {
        next.hasAlert = true;
      }
    }
  }

  if (next.hasAlert && strcmp(next.alertMessage, lastAlertAckMsg) != 0) {
    alertBeepSilenced = false;
  }
  if (memcmp(&next, &nurseryState, sizeof(NurseryState)) != 0) {
    nurseryState = next;
    displayDirty = true;
  }
}

void parsePostureJson(const String &body) {
  bool airGapped = nurseryState.airGapped;
  uint64_t cloudBytes = nurseryState.externalCloudBytes;
  bool auditOk = nurseryState.auditChainValid;

  extractJsonBool(body, "airGapped", &airGapped);
  extractJsonUint64(body, "externalCloudBytes", &cloudBytes);
  extractJsonBool(body, "auditChainValid", &auditOk);

  if (!nurseryState.postureValid || airGapped != nurseryState.airGapped ||
      cloudBytes != nurseryState.externalCloudBytes || auditOk != nurseryState.auditChainValid) {
    nurseryState.postureValid = true;
    nurseryState.airGapped = airGapped;
    nurseryState.externalCloudBytes = cloudBytes;
    nurseryState.auditChainValid = auditOk;
    displayDirty = true;
  }
}

void pollHub(uint64_t now) {
  lastPollAtMs = now;
  String snapBody;
  const int snapStatus = httpRequest("GET", "/api/snapshot", nullptr, &snapBody);
  if (snapStatus == 200) {
    lastHubContactMs = now;
    if (disconnectAlarmActive) {
      disconnectAlarmActive = false;
      disconnectAlarmSilenced = false;
      stopAudioAlarm();
      forceFullRefreshNext = true;
      setBanner("HUB LINK RESTORED", now);
    }
    parseSnapshotJson(snapBody);

    String postureBody;
    if (httpRequest("GET", "/api/privacy/posture", nullptr, &postureBody) == 200) {
      parsePostureJson(postureBody);
    }
  } else if (snapStatus == 401 || snapStatus == 403) {
    setBanner("RE-PAIR NEEDED (401)", now);
  }
}

// -----------------------------------------------------------------------------
// Independent 20-Second Disconnect Watchdog
// -----------------------------------------------------------------------------
void updateDisconnectWatchdog(uint64_t now) {
  const uint64_t referenceMs = lastHubContactMs > 0 ? lastHubContactMs : bootAtMs;
  const bool wifiDroppedAfterJoin = !lanOnline && everConnectedWifi;
  const bool timedOut = (now - referenceMs) > kDisconnectTimeoutMs;

  if (wifiDroppedAfterJoin || timedOut) {
    const char *reason = !lanOnline ? "WI-FI DROPPED" : "HUB SILENT > 20S";
    if (!disconnectAlarmActive || strcmp(disconnectReason, reason) != 0) {
      snprintf(disconnectReason, sizeof(disconnectReason), "%s", reason);
      if (!disconnectAlarmActive) {
        disconnectAlarmActive = true;
        disconnectAlarmSilenced = false;
        sosStepIdx = 0;
        lastSosStepMs = 0;
        forceFullRefreshNext = true;
        Serial.printf("WATCHDOG ALARM: LINK LOST (%s)\n", disconnectReason);
      }
      displayDirty = true;
    } else if (now - lastDisconnectRenderMs >= 15000) {
      displayDirty = true;
    }
  }
}

// -----------------------------------------------------------------------------
// EC11 Rotary Encoder & Action Execution
// -----------------------------------------------------------------------------
void executeRotaryAction(uint64_t now) {
  // First priority: silence an active disconnect alarm or nursery alert cue.
  if (disconnectAlarmActive && !disconnectAlarmSilenced) {
    disconnectAlarmSilenced = true;
    stopAudioAlarm();
    displayDirty = true;
    Serial.println("Disconnect alarm silenced by rotary press");
    return;
  }
  if (nurseryState.hasAlert && !alertBeepSilenced) {
    alertBeepSilenced = true;
    snprintf(lastAlertAckMsg, sizeof(lastAlertAckMsg), "%s", nurseryState.alertMessage);
    playClickTone(1200, 70);
    setBanner("ALERT ACKNOWLEDGED", now);
    return;
  }

  switch (selectedMode) {
    case RotaryMode::kStatus: {
      playClickTone(1400, 45);
      setBanner("REFRESHING HUB...", now);
      if (transportReady()) {
        pollHub(now);
      }
      break;
    }
    case RotaryMode::kPause15m: {
      playClickTone(1100, 60);
      if (!transportReady()) {
        setBanner("OFFLINE - CANNOT PAUSE", now);
        break;
      }
      const int code = httpRequest("POST", "/api/nursery/pause", "{\"minutes\":15}", nullptr);
      if (code >= 200 && code < 300) {
        setBanner("ALERTS PAUSED 15M", now);
        pollHub(now);
      } else {
        setBanner("PAUSE REQUEST FAILED", now);
      }
      break;
    }
    case RotaryMode::kSootheBrown: {
      playClickTone(980, 70);
      if (!transportReady()) {
        setBanner("OFFLINE - CANNOT SOOTHE", now);
        break;
      }
      const int code = httpRequest("POST", "/api/camera/soothe",
                                   "{\"sound\":\"brown\",\"durationSeconds\":60}", nullptr);
      if (code >= 200 && code < 300) {
        setBanner("BROWN NOISE 60S ON", now);
      } else {
        setBanner("SOOTHE UNAVAILABLE", now);
      }
      break;
    }
    case RotaryMode::kMuteBuzzer: {
      buzzerMuted = !buzzerMuted;
      if (buzzerMuted) {
        stopAudioAlarm();
        setBanner("BUZZER MUTED", now);
      } else {
        playClickTone(1600, 60);
        setBanner("BUZZER ACTIVE", now);
      }
      break;
    }
    default:
      break;
  }
}

void updateRotaryEncoder(uint64_t now) {
  // Gray-code quadrature transition table for EC11 detents.
  static constexpr int8_t kQuadTable[16] = {
      0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0,
  };
  const uint8_t cur = static_cast<uint8_t>((digitalRead(kEncoderA) << 1) | digitalRead(kEncoderB));
  if (cur != encPrevState) {
    const int8_t delta = kQuadTable[(encPrevState << 2) | cur];
    encPrevState = cur;
    encQuarterSteps += delta;
    if (encQuarterSteps >= 4) {
      encQuarterSteps = 0;
      selectedMode = static_cast<RotaryMode>(
          (static_cast<uint8_t>(selectedMode) + 1) % static_cast<uint8_t>(RotaryMode::kCount));
      playClickTone(1850, 18);
      displayDirty = true;
    } else if (encQuarterSteps <= -4) {
      encQuarterSteps = 0;
      const uint8_t count = static_cast<uint8_t>(RotaryMode::kCount);
      selectedMode =
          static_cast<RotaryMode>((static_cast<uint8_t>(selectedMode) + count - 1) % count);
      playClickTone(1550, 18);
      displayDirty = true;
    }
  }

  // Push switch debounce + short press / 5-second pairing hold.
  const int reading = digitalRead(kEncoderSw);
  if (reading != rawSwitch) {
    rawSwitch = reading;
    switchChangedAtMs = now;
  }
  if (rawSwitch != stableSwitch && now - switchChangedAtMs >= kDebounceMs) {
    stableSwitch = rawSwitch;
    if (stableSwitch == LOW) {
      switchPressedAtMs = now;
      switchHoldHandled = false;
    } else if (!switchHoldHandled) {
      executeRotaryAction(now);
    }
  }
  if (stableSwitch == LOW && !switchHoldHandled && now - switchPressedAtMs >= kPairHoldMs) {
    switchHoldHandled = true;
    pairingRequested = true;
    playClickTone(2100, 140);
    setBanner("CLAIMING WITH HUB...", now);
  }
}

// -----------------------------------------------------------------------------
// E-Ink Dashboard Rendering (296 x 128 Landscape)
// -----------------------------------------------------------------------------
void formatCloudBadge(char *out, size_t outSize) {
  if (!nurseryState.postureValid) {
    snprintf(out, outSize, "AIR-GAP --");
  } else if (nurseryState.externalCloudBytes == 0) {
    snprintf(out, outSize, "0 B CLOUD");
  } else if (nurseryState.externalCloudBytes < 1024) {
    snprintf(out, outSize, "%llu B CLD",
             static_cast<unsigned long long>(nurseryState.externalCloudBytes));
  } else {
    snprintf(out, outSize, "%llu KB CLD",
             static_cast<unsigned long long>(nurseryState.externalCloudBytes / 1024));
  }
}

void renderDisconnectScreen(uint64_t now) {
  display.clear(true);  // High-contrast black background
  display.drawRect(3, 3, kDisplayWidth - 6, kDisplayHeight - 6, false);
  display.drawText(14, 14, "LINK LOST - CHECK NURSERY", 1, false);
  display.drawHLine(10, 28, kDisplayWidth - 20, false);

  char line[48];
  const uint64_t ref = lastHubContactMs > 0 ? lastHubContactMs : bootAtMs;
  const unsigned long lostSec = static_cast<unsigned long>((now - ref) / 1000);
  snprintf(line, sizeof(line), "%s (%lus)", disconnectReason, lostSec);
  display.drawText(14, 38, line, 1, false);

  snprintf(line, sizeof(line), "LAST POS: %s", nurseryState.position);
  display.drawText(14, 58, line, 1, false);

  if (nurseryState.hasAlert) {
    snprintf(line, sizeof(line), "LAST ALERT: %.26s", nurseryState.alertMessage);
    display.drawText(14, 74, line, 1, false);
  }

  display.fillRect(10, 96, kDisplayWidth - 20, 22, false);
  display.drawText(18, 103,
                   disconnectAlarmSilenced ? "ALARM SILENCED - WAITING LINK"
                                           : "PRESS DIAL TO SILENCE SOS",
                   1, true);
  display.flush(true);
  lastDisconnectRenderMs = now;

  Serial.printf("[E-INK] LINK LOST - CHECK NURSERY | %s (%lus)\n", disconnectReason, lostSec);
}

void renderDashboard(uint64_t now) {
  if (disconnectAlarmActive) {
    renderDisconnectScreen(now);
    return;
  }

  display.clear(false);

  // Header bar (inverted black ribbon)
  display.fillRect(0, 0, kDisplayWidth, 20, true);
  char headerLeft[36];
  snprintf(headerLeft, sizeof(headerLeft), "%.12s:%s", nurseryState.roomName,
           nurseryState.cameraStatus);
  display.drawText(6, 6, headerLeft, 1, false);

  char cloudBadge[20];
  formatCloudBadge(cloudBadge, sizeof(cloudBadge));
  display.drawText(206, 6, cloudBadge, 1, false);

  // Main 3-column telemetry cards (y = 24..74)
  display.drawRect(4, 24, 92, 48, true);
  display.drawText(10, 29, "POSITION", 1, true);
  display.drawText(10, 44, nurseryState.position, 2, true);

  display.drawRect(102, 24, 92, 48, true);
  display.drawText(108, 29, "BREATHING", 1, true);
  char breathBuf[16];
  if (nurseryState.hasBreathing) {
    snprintf(breathBuf, sizeof(breathBuf), "%.0f BPM", nurseryState.breathingBpm);
  } else {
    snprintf(breathBuf, sizeof(breathBuf), "%.8s", nurseryState.breathingState);
  }
  display.drawText(108, 44, breathBuf, 2, true);

  display.drawRect(200, 24, 92, 48, true);
  display.drawText(206, 29, "CLIMATE", 1, true);
  char tempBuf[16];
  char humBuf[16];
  if (nurseryState.hasTemp) {
    snprintf(tempBuf, sizeof(tempBuf), "%.1f C", nurseryState.tempC);
  } else {
    snprintf(tempBuf, sizeof(tempBuf), "--.- C");
  }
  if (nurseryState.hasHumidity) {
    snprintf(humBuf, sizeof(humBuf), "%.0f%% RH", nurseryState.humidityPct);
  } else {
    snprintf(humBuf, sizeof(humBuf), "--%% RH");
  }
  display.drawText(206, 42, tempBuf, 1, true);
  display.drawText(206, 56, humBuf, 1, true);

  // Alert / feedback banner (y = 77..99)
  const bool showTempBanner = (statusBanner[0] != '\0' && now < bannerExpiresAtMs);
  if (nurseryState.hasAlert) {
    display.fillRect(4, 77, kDisplayWidth - 8, 21, true);
    char alertLine[44];
    snprintf(alertLine, sizeof(alertLine), "! %.38s", nurseryState.alertMessage);
    display.drawText(10, 84, alertLine, 1, false);
  } else if (showTempBanner) {
    display.drawRect(4, 77, kDisplayWidth - 8, 21, true);
    display.drawText(10, 84, statusBanner, 1, true);
  } else if (nurseryState.alertsPaused) {
    display.drawRect(4, 77, kDisplayWidth - 8, 21, true);
    display.drawText(10, 84, "ALERTS PAUSED (PARENT CHECK-IN)", 1, true);
  } else {
    display.drawRect(4, 77, kDisplayWidth - 8, 21, true);
    display.drawText(10, 84,
                     buzzerMuted ? "ALL CLEAR | BUZZER MUTED" : "ALL CLEAR | LOCAL LAN ONLY", 1,
                     true);
  }

  // Rotary action bar (y = 104..125)
  static constexpr const char *kModeLabels[4] = {"STATUS", "PAUSE15", "SOOTHE", "MUTE"};
  constexpr int16_t kSlotW = 72;
  for (uint8_t i = 0; i < 4; ++i) {
    const int16_t sx = static_cast<int16_t>(4 + i * (kSlotW + 2));
    const bool active = static_cast<uint8_t>(selectedMode) == i;
    if (active) {
      display.fillRect(sx, 104, kSlotW, 20, true);
      display.drawText(sx + 6, 111, kModeLabels[i], 1, false);
    } else {
      display.drawRect(sx, 104, kSlotW, 20, true);
      display.drawText(sx + 6, 111, kModeLabels[i], 1, true);
    }
  }

  display.flush(forceFullRefreshNext);
  forceFullRefreshNext = false;

  Serial.printf("[E-INK] %s | Pos:%s | Breath:%s | %s %s | %s | Mode:%s\n", headerLeft,
                nurseryState.position, breathBuf, tempBuf, humBuf, cloudBadge,
                kModeLabels[static_cast<uint8_t>(selectedMode)]);
}

// -----------------------------------------------------------------------------
// CNP v0.1 Local Info Server & Wi-Fi Lifecycle
// -----------------------------------------------------------------------------
void serveInfo() {
  char body[240];
  snprintf(body, sizeof(body),
           "{\"cnp_version\":\"0.1\",\"node_id\":\"%s\",\"role\":\"companion\","
           "\"profile\":\"maker\",\"capabilities\":[\"haptics\",\"button\"],"
           "\"data_tier\":\"semantic_only\",\"claimed\":%s,\"pairing\":%s}",
           kNodeId, authToken.isEmpty() ? "false" : "true", pairingRequested ? "true" : "false");
  infoServer.sendHeader("Cache-Control", "no-store");
  infoServer.send(200, "application/json", body);
}

void updateConnectivity(uint64_t now) {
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
    Serial.println("Wi-Fi disconnected");
    return;
  }

  everConnectedWifi = true;
  Serial.printf("Wi-Fi connected (%s)\n", WiFi.localIP().toString().c_str());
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
      MDNS.addServiceTxt("cunea-node", "tcp", "role", "companion");
      MDNS.addServiceTxt("cunea-node", "tcp", "profile", "maker");
    }
    discoverHubViaMdns(now);
  }
  displayDirty = true;
}

}  // namespace

void setup() {
  Serial.begin(115200);
  bootAtMs = uptimeMs();

  pinMode(kEncoderA, INPUT_PULLUP);
  pinMode(kEncoderB, INPUT_PULLUP);
  pinMode(kEncoderSw, INPUT_PULLUP);
  pinMode(kStatusLed, OUTPUT);
  pinMode(kBuzzerPin, OUTPUT);
  digitalWrite(kStatusLed, LOW);

  encPrevState = static_cast<uint8_t>((digitalRead(kEncoderA) << 1) | digitalRead(kEncoderB));
  rawSwitch = stableSwitch = digitalRead(kEncoderSw);

  initHaptics();
  display.begin();
  loadStorage();

  if (!validNodeId() || kWifiSsid[0] == '\0') {
    Serial.println("Set kNodeId and kWifiSsid in your local sketch copy before flashing");
    setBanner("CONFIGURE WI-FI IN SKETCH", bootAtMs);
    renderDashboard(bootAtMs);
    return;
  }

  if (authToken.isEmpty() && strlen(kPairCode) == 6) {
    pairingRequested = true;
  }

  infoServer.on(kInfoPath, HTTP_GET, serveInfo);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(kWifiSsid, kWifiPassword);

  setBanner("CONNECTING TO HUB...", bootAtMs);
  renderDashboard(bootAtMs);
}

void loop() {
  const uint64_t now = uptimeMs();
  updateConnectivity(now);
  updateRotaryEncoder(now);

  if (lanOnline) {
    infoServer.handleClient();
    if (disconnectAlarmActive && now - lastMdnsSearchMs >= kMdnsRetryIntervalMs) {
      discoverHubViaMdns(now);
    }
  }

  if (transportReady()) {
    if (pairingRequested) {
      claimCompanionNode(now);
    }
    if (now - lastPollAtMs >= kPollIntervalMs) {
      pollHub(now);
    }
  }

  updateDisconnectWatchdog(now);
  updateDisconnectSos(now);
  updateNurseryAlertCue(now);

  if (bannerExpiresAtMs > 0 && now >= bannerExpiresAtMs) {
    bannerExpiresAtMs = 0;
    statusBanner[0] = '\0';
    displayDirty = true;
  }

  if (displayDirty) {
    displayDirty = false;
    renderDashboard(now);
  }

  delay(4);
}
