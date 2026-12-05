#!/usr/bin/env node
// Renders OpenSenses's concentric-ring app icon into dist/icon.icns using macOS CoreGraphics + iconutil.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const iconsetDir = path.join(distDir, "icon.iconset");
const masterPng = path.join(distDir, "icon-1024.png");
const outIcns = path.join(distDir, "icon.icns");

fs.mkdirSync(iconsetDir, { recursive: true });

const swiftSource = `
import AppKit
import CoreGraphics

let size = 1024
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else { exit(1) }

ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)

// Rounded macOS squircle background
let rect = CGRect(x: 64, y: 64, width: 896, height: 896)
let bgPath = CGPath(roundedRect: rect, cornerWidth: 210, cornerHeight: 210, transform: nil)
ctx.saveGState()
ctx.addPath(bgPath)
ctx.clip()
let bgColors = [
    CGColor(red: 0.09, green: 0.11, blue: 0.14, alpha: 1.0),
    CGColor(red: 0.05, green: 0.06, blue: 0.08, alpha: 1.0),
] as CFArray
if let grad = CGGradient(colorsSpace: cs, colors: bgColors, locations: [0, 1]) {
    ctx.drawLinearGradient(grad, start: CGPoint(x: 64, y: 960), end: CGPoint(x: 960, y: 64), options: [])
}
let glowColors = [
    CGColor(red: 0.50, green: 0.71, blue: 0.62, alpha: 0.28),
    CGColor(red: 0.50, green: 0.71, blue: 0.62, alpha: 0.0),
] as CFArray
if let radial = CGGradient(colorsSpace: cs, colors: glowColors, locations: [0, 1]) {
    ctx.drawRadialGradient(radial, startCenter: CGPoint(x: 512, y: 540), startRadius: 10, endCenter: CGPoint(x: 512, y: 512), endRadius: 460, options: [])
}
ctx.restoreGState()

// Subtle border
ctx.addPath(bgPath)
ctx.setStrokeColor(CGColor(red: 0.17, green: 0.20, blue: 0.25, alpha: 1.0))
ctx.setLineWidth(10)
ctx.strokePath()

// Concentric sense rings
func ring(_ r: CGFloat, _ width: CGFloat, _ alpha: CGFloat) {
    let b = CGRect(x: 512 - r, y: 512 - r, width: r * 2, height: r * 2)
    ctx.setStrokeColor(CGColor(red: 0.56, green: 0.80, blue: 0.70, alpha: alpha))
    ctx.setLineWidth(width)
    ctx.strokeEllipse(in: b)
}
ring(300, 44, 0.34)
ring(200, 48, 0.72)

let core = CGRect(x: 512 - 96, y: 512 - 96, width: 192, height: 192)
ctx.setFillColor(CGColor(red: 0.56, green: 0.80, blue: 0.70, alpha: 1.0))
ctx.fillEllipse(in: core)

guard let img = ctx.makeImage() else { exit(2) }
let rep = NSBitmapImageRep(cgImage: img)
guard let png = rep.representation(using: .png, properties: [:]) else { exit(3) }
try! png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
`;

const tmpSwift = path.join(distDir, "render-icon.swift");
fs.writeFileSync(tmpSwift, swiftSource);
try {
  execFileSync("swift", [tmpSwift, masterPng], { stdio: "inherit" });
} finally {
  fs.rmSync(tmpSwift, { force: true });
}

for (const s of [16, 32, 128, 256, 512]) {
  execFileSync("sips", ["-z", String(s), String(s), masterPng, "--out", path.join(iconsetDir, `icon_${s}x${s}.png`)], { stdio: "ignore" });
  if (s <= 256) {
    execFileSync("sips", ["-z", String(s * 2), String(s * 2), masterPng, "--out", path.join(iconsetDir, `icon_${s}x${s}@2x.png`)], { stdio: "ignore" });
  }
}

execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", outIcns], { stdio: "inherit" });
fs.rmSync(iconsetDir, { recursive: true, force: true });
console.log(`built ${path.relative(root, outIcns)}`);
