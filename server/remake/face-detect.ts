import { pruneCache } from '../storage-maintenance.ts';
import { runCommand as exec } from '../child-processes.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RemakeFaceBox, RemakeFaceDetectionStatus, RemakeRoleOccurrence } from '../../shared/remake-types.ts';
import { probeRemakeInput, resolveMediaBinaries } from '../media/ffmpeg.ts';

const source = String.raw`
import Foundation
import CoreGraphics
import ImageIO
import Vision

struct Frame: Decodable { let shotIndex: Int; let absPath: String }
struct Box: Encodable { let x, y, w, h: CGFloat }
struct Occurrence: Encodable { let shotIndex: Int; let box: Box; let position: String }
struct Cluster {
    var occurrences: [Occurrence]
    var print: VNFeaturePrintObservation
    var area: CGFloat
    var portrait: CGImage
}
enum Failure: Error { case image, feature, jpeg }

func process(_ frame: Frame, _ clusters: inout [Cluster]) throws {
    let url = URL(fileURLWithPath: frame.absPath)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw Failure.image }
    let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    let request = VNDetectFaceRectanglesRequest()
    try VNImageRequestHandler(cgImage: image).perform([request])
    for face in request.results ?? [] {
        let rect = face.boundingBox.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        let area = rect.width * rect.height
        guard !rect.isNull, area >= 0.008 else { continue }
        let box = Box(x: rect.minX, y: 1 - rect.maxY, w: rect.width, h: rect.height)
        let position = rect.midX < 0.38 ? "left" : rect.midX > 0.62 ? "right" : "center"
        let occurrence = Occurrence(shotIndex: frame.shotIndex, box: box, position: position)
        let pixels = CGRect(x: box.x * bounds.width, y: box.y * bounds.height,
                            width: box.w * bounds.width, height: box.h * bounds.height)
        let crop = pixels.insetBy(dx: -0.65 * pixels.width, dy: -0.85 * pixels.height)
        guard let portrait = image.cropping(to: crop.integral.intersection(bounds)) else { throw Failure.image }
        let feature = VNGenerateImageFeaturePrintRequest()
        try VNImageRequestHandler(cgImage: portrait).perform([feature])
        guard let observation = feature.results?.first as? VNFeaturePrintObservation else { throw Failure.feature }
        var nearest: Int?
        var best: Float = 0.72
        for (i, group) in clusters.enumerated() {
            if group.occurrences.contains(where: { $0.shotIndex == frame.shotIndex }) { continue }
            var distance: Float = 0
            try observation.computeDistance(&distance, to: group.print)
            if distance < best { nearest = i; best = distance }
        }
        if let i = nearest {
            clusters[i].occurrences.append(occurrence)
            if area > clusters[i].area {
                clusters[i].area = area
                clusters[i].portrait = portrait
                clusters[i].print = observation
            }
        } else {
            clusters.append(Cluster(occurrences: [occurrence], print: observation, area: area, portrait: portrait))
        }
    }
}

let out = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let frames = try JSONDecoder().decode([Frame].self, from: Data(CommandLine.arguments[2].utf8))
var clusters = [Cluster]()
for frame in frames {
    try autoreleasepool { try process(frame, &clusters) }
}
let roles = clusters.sorted {
    let a = $0.occurrences.count, b = $1.occurrences.count
    return a == b ? $0.area > $1.area : a > b
}.prefix(6)
for (i, role) in roles.enumerated() {
    let url = out.appendingPathComponent("role-\(i).jpg")
    guard let jpeg = CGImageDestinationCreateWithURL(url as CFURL, "public.jpeg" as CFString, 1, nil)
        else { throw Failure.jpeg }
    CGImageDestinationAddImage(jpeg, role.portrait, [kCGImageDestinationLossyCompressionQuality: 0.92] as CFDictionary)
    guard CGImageDestinationFinalize(jpeg) else { throw Failure.jpeg }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(roles.map { $0.occurrences }))
`;

export function isFaceDetectionAvailable(): boolean {
  return process.platform === 'darwin' && existsSync('/usr/bin/swift') && existsSync('/usr/bin/swiftc');
}

const cache = path.join(os.tmpdir(), 'opentv-vision-face-cluster-v1');
const binary = path.join(cache, createHash('sha256').update(source).digest('hex').slice(0, 16));
let building: Promise<void> | undefined;

async function compile() {
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const info = await lstat(cache);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error('Unsafe Vision cache');
  if ((await lstat(binary).catch(() => null))?.isFile()) return;
  const dir = await mkdtemp(path.join(cache, 'build-'));
  try {
    const file = path.join(dir, 'main.swift');
    const output = path.join(dir, 'vision');
    await writeFile(file, source);
    await exec('/usr/bin/swiftc', [file, '-o', output], { timeout: 120_000 });
    await rename(output, binary);
    await pruneCache(binary, 'vision').catch(() => undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface Detection {
  status: RemakeFaceDetectionStatus;
  roles: Array<{ label: string; cropAbsPath: string; occurrences: RemakeRoleOccurrence[]; shotIndices: number[] }>;
}

export async function detectAndClusterFaces(
  framePaths: Array<{ shotIndex: number; absPath: string }>, outputDir: string,
): Promise<Detection> {
  const unavailable: Detection = { status: 'unavailable', roles: [] };
  if (!isFaceDetectionAvailable()) return unavailable;
  try {
    await (building ??= compile().finally(() => { building = undefined; }));
    await mkdir(outputDir, { recursive: true });
    const { stdout } = await exec(binary, [outputDir, JSON.stringify(framePaths)], { timeout: 20_000 });
    const groups: RemakeRoleOccurrence[][] = JSON.parse(stdout);
    const roles = groups.map((occurrences, i) => ({
      label: '人物 ' + (i + 1), cropAbsPath: path.resolve(outputDir, 'role-' + i + '.jpg'),
      occurrences, shotIndices: occurrences.map(o => o.shotIndex),
    }));
    return { status: roles.length ? 'ready' : 'empty', roles };
  } catch {
    return unavailable;
  }
}

export async function cropFaceRegion(frameAbsPath: string, box: RemakeFaceBox, outAbsPath: string): Promise<void> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  const { width, height } = await probeRemakeInput(frameAbsPath, 'image');
  const x = Math.floor(box.x * width);
  const y = Math.floor(box.y * height);
  const w = Math.min(width - x, Math.max(1, Math.round(box.w * width)));
  const h = Math.min(height - y, Math.max(1, Math.round(box.h * height)));
  await exec(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', frameAbsPath,
    '-vf', `crop=${w}:${h}:${x}:${y}:exact=1`, '-frames:v', '1', '-q:v', '2', outAbsPath], { timeout: 20_000 });
}
