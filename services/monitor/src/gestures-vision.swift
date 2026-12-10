import CoreML
import Foundation
import ImageIO
import Vision

struct HandPoint: Encodable {
    let x: Double
    let y: Double
    let confidence: Float
}

struct BoundingBox: Encodable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct Hand: Encodable {
    let landmarks: [HandPoint]
    let boundingBox: BoundingBox
    let handedness: String
}

struct Frame: Decodable { let jpegBase64: String }
struct Detection: Encodable { let hands: [Hand] }

// MediaPipe Hands joint order. Image coordinates always refer to the JPEG raster.
let joints: [VNHumanHandPoseObservation.JointName] = [
    .wrist, .thumbCMC, .thumbMP, .thumbIP, .thumbTip,
    .indexMCP, .indexPIP, .indexDIP, .indexTip,
    .middleMCP, .middlePIP, .middleDIP, .middleTip,
    .ringMCP, .ringPIP, .ringDIP, .ringTip,
    .littleMCP, .littlePIP, .littleDIP, .littleTip
]

let request = VNDetectHumanHandPoseRequest()
request.maximumHandCount = 2
if #available(macOS 14.0, *), let stages = try? request.supportedComputeStageDevices {
    for (stage, devices) in stages {
        if let neuralEngine = devices.first(where: {
            if case .neuralEngine = $0 { return true }
            return false
        }) {
            request.setComputeDevice(neuralEngine, for: stage)
        }
    }
}

func detect(_ jpeg: Data) throws -> [Hand] {
    let handler = VNImageRequestHandler(data: jpeg, orientation: .up, options: [:])
    try handler.perform([request])
    return (request.results ?? []).compactMap { observation in
        let points = joints.compactMap { joint -> HandPoint? in
            guard let point = try? observation.recognizedPoint(joint),
                  point.x.isFinite, point.y.isFinite, point.confidence.isFinite else { return nil }
            return HandPoint(x: min(1, max(0, point.x)), y: min(1, max(0, 1 - point.y)),
                             confidence: point.confidence)
        }
        guard points.count == joints.count else { return nil }
        let xs = points.map(\.x), ys = points.map(\.y)
        guard let left = xs.min(), let top = ys.min(), let right = xs.max(), let bottom = ys.max(),
              right > left, bottom > top else { return nil }
        var handedness = "unknown"
        if #available(macOS 12.0, *) {
            switch observation.chirality {
            case .left: handedness = "left"
            case .right: handedness = "right"
            default: break
            }
        }
        return Hand(landmarks: points, boundingBox: BoundingBox(x: left, y: top, w: right - left, h: bottom - top),
                    handedness: handedness)
    }
}

let encoder = JSONEncoder()
let decoder = JSONDecoder()
func respond(_ hands: [Hand]) throws {
    var line = try encoder.encode(Detection(hands: hands))
    line.append(0x0A)
    try FileHandle.standardOutput.write(contentsOf: line)
}

do {
    switch Array(CommandLine.arguments.dropFirst()) {
    case ["--daemon"]:
        while let line = readLine() {
            try autoreleasepool {
                let frame = try? decoder.decode(Frame.self, from: Data(line.utf8))
                let jpeg = frame.flatMap { Data(base64Encoded: $0.jpegBase64) }
                try respond((try? jpeg.map(detect)) ?? [])
            }
        }
    case let paths where paths.count == 1:
        try respond(detect(Data(contentsOf: URL(fileURLWithPath: paths[0]))))
    default:
        FileHandle.standardError.write(Data("Usage: cunea-vision-hands <jpeg-path | --daemon>\n".utf8))
        exit(2)
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
