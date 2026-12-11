import CoreML
import Foundation
import ImageIO
import Vision

struct PoseKeypointPayload: Encodable {
    let name: String
    let x: Double
    let y: Double
    let confidence: Float
}

struct PoseBBoxPayload: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct PosePersonPayload: Encodable {
    let keypoints: [PoseKeypointPayload]
    let bbox: PoseBBoxPayload?
    let adultPresent: Bool
}

struct PoseResponsePayload: Encodable {
    let ok: Bool
    let elapsedMs: Double
    let people: [PosePersonPayload]
    let error: String?
}

struct PoseRequestPayload: Decodable {
    let jpegBase64: String?
    let imagePath: String?
    let path: String?
}

let trackedJoints: [(name: String, joint: VNHumanBodyPoseObservation.JointName)] = [
    ("nose", .nose),
    ("neck", .neck),
    ("leftShoulder", .leftShoulder),
    ("rightShoulder", .rightShoulder),
    ("leftHip", .leftHip),
    ("rightHip", .rightHip),
    ("leftElbow", .leftElbow),
    ("rightElbow", .rightElbow),
    ("leftWrist", .leftWrist),
    ("rightWrist", .rightWrist),
    ("leftKnee", .leftKnee),
    ("rightKnee", .rightKnee),
    ("leftAnkle", .leftAnkle),
    ("rightAnkle", .rightAnkle),
]

let minKeypointConfidence: Float = 0.05
let adultHeightThreshold: Double = 0.55
let adultAreaThreshold: Double = 0.26

let bodyPoseRequest = VNDetectHumanBodyPoseRequest()
if #available(macOS 14.0, *) {
    if let stages = try? bodyPoseRequest.supportedComputeStageDevices {
        for (stage, devices) in stages {
            if let neuralEngine = devices.first(where: {
                if case .neuralEngine = $0 { return true }
                return false
            }) {
                bodyPoseRequest.setComputeDevice(neuralEngine, for: stage)
            }
        }
    }
} else {
    bodyPoseRequest.usesCPUOnly = false
}

func elapsedSince(_ startNs: UInt64) -> Double {
    let nowNs = DispatchTime.now().uptimeNanoseconds
    let deltaNs = nowNs >= startNs ? nowNs - startNs : 0
    let ms = Double(deltaNs) / 1_000_000.0
    return (ms * 100.0).rounded() / 100.0
}

func classifyAdultScale(bbox: PoseBBoxPayload?) -> Bool {
    guard let bbox = bbox else { return false }
    let area = bbox.width * bbox.height
    return bbox.height >= adultHeightThreshold || area >= adultAreaThreshold
}

func detectPeople(imageData: Data) throws -> [PosePersonPayload] {
    let handler = VNImageRequestHandler(data: imageData, orientation: .up, options: [:])
    try handler.perform([bodyPoseRequest])
    return (bodyPoseRequest.results ?? []).compactMap { observation in
        var keypoints: [PoseKeypointPayload] = []
        keypoints.reserveCapacity(trackedJoints.count)

        for entry in trackedJoints {
            guard let point = try? observation.recognizedPoint(entry.joint),
                  point.x.isFinite, point.y.isFinite, point.confidence.isFinite,
                  point.confidence >= minKeypointConfidence else {
                continue
            }
            let x = min(1.0, max(0.0, Double(point.x)))
            let y = min(1.0, max(0.0, 1.0 - Double(point.y)))
            let confidence = min(1.0, max(0.0, point.confidence))
            keypoints.append(PoseKeypointPayload(name: entry.name, x: x, y: y, confidence: confidence))
        }

        guard !keypoints.isEmpty else { return nil }
        let xs = keypoints.map(\.x)
        let ys = keypoints.map(\.y)
        var bbox: PoseBBoxPayload? = nil
        if let left = xs.min(), let right = xs.max(), let top = ys.min(), let bottom = ys.max() {
            let width = max(0.0, right - left)
            let height = max(0.0, bottom - top)
            if width > 0.0 || height > 0.0 {
                bbox = PoseBBoxPayload(x: left, y: top, width: width, height: height)
            }
        }
        return PosePersonPayload(
            keypoints: keypoints,
            bbox: bbox,
            adultPresent: classifyAdultScale(bbox: bbox)
        )
    }
}

let encoder = JSONEncoder()
let decoder = JSONDecoder()

func emit(_ payload: PoseResponsePayload) throws {
    var line = try encoder.encode(payload)
    line.append(0x0A)
    try FileHandle.standardOutput.write(contentsOf: line)
}

func processData(_ data: Data) -> PoseResponsePayload {
    let startNs = DispatchTime.now().uptimeNanoseconds
    do {
        let people = try detectPeople(imageData: data)
        return PoseResponsePayload(ok: true, elapsedMs: elapsedSince(startNs), people: people, error: nil)
    } catch {
        return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "\(error)")
    }
}

func processJsonLine(_ line: String) -> PoseResponsePayload {
    let startNs = DispatchTime.now().uptimeNanoseconds
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "empty input")
    }
    guard let request = try? decoder.decode(PoseRequestPayload.self, from: Data(trimmed.utf8)) else {
        return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "invalid json")
    }
    if let b64 = request.jpegBase64 {
        guard let data = Data(base64Encoded: b64), !data.isEmpty else {
            return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "invalid base64")
        }
        return processData(data)
    }
    if let filePath = request.imagePath ?? request.path {
        do {
            let data = try Data(contentsOf: URL(fileURLWithPath: filePath))
            return processData(data)
        } catch {
            return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "unreadable image path")
        }
    }
    return PoseResponsePayload(ok: false, elapsedMs: elapsedSince(startNs), people: [], error: "missing jpegBase64 or imagePath")
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    switch args {
    case [], ["--daemon"]:
        while let line = readLine() {
            try autoreleasepool {
                try emit(processJsonLine(line))
            }
        }
    case let paths where paths.count == 1 && !paths[0].hasPrefix("-"):
        let data = try Data(contentsOf: URL(fileURLWithPath: paths[0]))
        try emit(processData(data))
    default:
        FileHandle.standardError.write(Data("Usage: cunea-vision-pose [<image-path> | --daemon]\n".utf8))
        exit(2)
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
