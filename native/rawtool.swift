// rawtool: small helper that uses Apple's own RAW engine (Core Image) so the app
// can read Sony ARW and other RAW files without extra libraries.
//
//   rawtool info   <raw>                          -> JSON metadata on stdout
//   rawtool thumb  <raw> <out.jpg> <maxPx>        -> embedded preview as JPEG
//   rawtool decode <raw> <out.bin> <maxPx> <lumaNR> <colorNR>
//        -> linear-light sRGB, half-float RGBA. Header: "SLRW" u32 width u32 height.
//   rawtool encode <in.bin> <out> <fmt jpeg|png|tiff> <quality 0-1> <bits 8|16> [<raw for metadata>]
//        -> in.bin header "SLPX" u32 w u32 h u32 bits, then RGBA8 or RGBA16 pixels (sRGB)

import Foundation
import CoreImage
import ImageIO
import UniformTypeIdentifiers
import Vision
import CoreVideo

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: rawtool info|thumb|decode|encode ...") }
let cmd = args[1]
let inURL = URL(fileURLWithPath: args[2])

func u32(_ v: Int) -> Data { var x = UInt32(v).littleEndian; return Data(bytes: &x, count: 4) }

func metadata(_ url: URL) -> [String: Any] {
    var out: [String: Any] = [:]
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any] else { return out }
    out["width"] = props[kCGImagePropertyPixelWidth as String]
    out["height"] = props[kCGImagePropertyPixelHeight as String]
    out["orientation"] = props[kCGImagePropertyOrientation as String]
    if let exif = props[kCGImagePropertyExifDictionary as String] as? [String: Any] {
        out["iso"] = (exif[kCGImagePropertyExifISOSpeedRatings as String] as? [Any])?.first
        out["exposureTime"] = exif[kCGImagePropertyExifExposureTime as String]
        out["fNumber"] = exif[kCGImagePropertyExifFNumber as String]
        out["focalLength"] = exif[kCGImagePropertyExifFocalLength as String]
        out["lens"] = exif[kCGImagePropertyExifLensModel as String]
        out["date"] = exif[kCGImagePropertyExifDateTimeOriginal as String]
    }
    if let tiff = props[kCGImagePropertyTIFFDictionary as String] as? [String: Any] {
        out["make"] = tiff[kCGImagePropertyTIFFMake as String]
        out["model"] = tiff[kCGImagePropertyTIFFModel as String]
    }
    if let f = CIRAWFilter(imageURL: url) {
        out["asShotTemp"] = f.neutralTemperature
        out["asShotTint"] = f.neutralTint
        out["lumaNR"] = f.luminanceNoiseReductionAmount
        out["colorNR"] = f.colorNoiseReductionAmount
        let s = f.nativeSize
        out["rawWidth"] = Int(s.width); out["rawHeight"] = Int(s.height)
    }
    return out
}

switch cmd {
case "info":
    let data = try! JSONSerialization.data(withJSONObject: metadata(inURL), options: [])
    FileHandle.standardOutput.write(data)

case "thumb":
    guard args.count >= 5, let maxPx = Int(args[4]) else { fail("thumb <raw> <out> <maxPx>") }
    guard let src = CGImageSourceCreateWithURL(inURL as CFURL, nil) else { fail("cannot open") }
    let opts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageIfAbsent: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPx,
    ]
    guard let img = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { fail("no thumbnail") }
    let outURL = URL(fileURLWithPath: args[3])
    guard let dst = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { fail("cannot write") }
    CGImageDestinationAddImage(dst, img, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    if !CGImageDestinationFinalize(dst) { fail("write failed") }

case "decode":
    guard args.count >= 7, let maxPx = Int(args[4]), let lnr = Float(args[5]), let cnr = Float(args[6]) else {
        fail("decode <raw> <out> <maxPx> <lumaNR> <colorNR>")
    }
    guard let f = CIRAWFilter(imageURL: inURL) else { fail("not a supported RAW file") }
    // Flat, scene-linear output: the app applies its own tone curve on the GPU.
    f.boostAmount = 0
    f.boostShadowAmount = 0
    f.sharpnessAmount = 0
    f.isLensCorrectionEnabled = true
    if lnr >= 0 { f.luminanceNoiseReductionAmount = lnr }
    if cnr >= 0 { f.colorNoiseReductionAmount = cnr }
    f.extendedDynamicRangeAmount = 1
    // Scale down for previews.
    let native = f.nativeSize
    let longEdge = max(native.width, native.height)
    if maxPx > 0 && CGFloat(maxPx) < longEdge { f.scaleFactor = Float(CGFloat(maxPx) / longEdge) }
    guard let img = f.outputImage else { fail("decode failed") }
    let ext = img.extent.integral
    let w = Int(ext.width), h = Int(ext.height)
    let linear = CGColorSpace(name: CGColorSpace.extendedLinearSRGB)!
    let ctx = CIContext(options: [.workingColorSpace: linear, .workingFormat: CIFormat.RGBAh])
    let rowBytes = w * 8
    var buf = Data(count: rowBytes * h)
    buf.withUnsafeMutableBytes { p in
        ctx.render(img, toBitmap: p.baseAddress!, rowBytes: rowBytes,
                   bounds: CGRect(x: ext.minX, y: ext.minY, width: CGFloat(w), height: CGFloat(h)),
                   format: .RGBAh, colorSpace: linear)
    }
    var out = Data("SLRW".utf8); out.append(u32(w)); out.append(u32(h)); out.append(buf)
    do { try out.write(to: URL(fileURLWithPath: args[3])) } catch { fail("write failed: \(error)") }
    print("{\"width\":\(w),\"height\":\(h)}")

case "encode":
    guard args.count >= 7, let q = Double(args[5]) else { fail("encode <in.bin> <out> <fmt> <q> <bits> [raw]") }
    let fmt = args[4]
    guard let data = try? Data(contentsOf: inURL), data.count > 16, String(data: data.prefix(4), encoding: .utf8) == "SLPX" else { fail("bad pixel file") }
    func rd(_ o: Int) -> Int { Int(data.subdata(in: o..<o+4).withUnsafeBytes { $0.load(as: UInt32.self) }) }
    let w = rd(4), h = rd(8), bits = rd(12)
    let bpc = bits == 16 ? 2 : 1
    let pixels = data.subdata(in: 16..<(16 + w * h * 4 * bpc))
    let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
    let info: UInt32 = bits == 16
        ? CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder16Little.rawValue
        : CGImageAlphaInfo.noneSkipLast.rawValue
    guard let provider = CGDataProvider(data: pixels as CFData),
          let cg = CGImage(width: w, height: h, bitsPerComponent: 8 * bpc, bitsPerPixel: 32 * bpc,
                           bytesPerRow: w * 4 * bpc, space: srgb, bitmapInfo: CGBitmapInfo(rawValue: info),
                           provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    else { fail("cannot build image") }
    let type: UTType = fmt == "png" ? .png : (fmt == "tiff" ? .tiff : .jpeg)
    let outURL = URL(fileURLWithPath: args[3])
    guard let dst = CGImageDestinationCreateWithURL(outURL as CFURL, type.identifier as CFString, 1, nil) else { fail("cannot write") }
    var props: [CFString: Any] = [:]
    if type == .jpeg { props[kCGImageDestinationLossyCompressionQuality] = q }
    // Carry over camera EXIF (no orientation: pixels are already upright).
    if args.count >= 8, let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[7]) as CFURL, nil),
       let sp = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] {
        for k in [kCGImagePropertyExifDictionary, kCGImagePropertyTIFFDictionary, kCGImagePropertyGPSDictionary] {
            if var d = sp[k] as? [CFString: Any] {
                d.removeValue(forKey: kCGImagePropertyTIFFOrientation)
                d.removeValue(forKey: kCGImagePropertyExifPixelXDimension)
                d.removeValue(forKey: kCGImagePropertyExifPixelYDimension)
                props[k] = d
            }
        }
        var tiff = (props[kCGImagePropertyTIFFDictionary] as? [CFString: Any]) ?? [:]
        tiff[kCGImagePropertyTIFFSoftware] = "Silverline"
        props[kCGImagePropertyTIFFDictionary] = tiff
    }
    props[kCGImagePropertyOrientation] = 1
    CGImageDestinationAddImage(dst, cg, props as CFDictionary)
    if !CGImageDestinationFinalize(dst) { fail("write failed") }
    print("{\"ok\":true}")

case "segment":
    // segment <in.png> <out-prefix> <people|subject>
    // On-device Apple Vision. Writes one grey PNG per found instance (<prefix>-0.png, -1.png, ...),
    // same size as the input, and prints {"count":n}.
    guard args.count >= 5 else { fail("usage: segment <in.png> <out-prefix> <people|subject>") }
    let inURL = URL(fileURLWithPath: args[2])
    guard let src = CGImageSourceCreateWithURL(inURL as CFURL, nil), let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { fail("cannot read image") }
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    let req: VNImageBasedRequest = args[4] == "people" ? VNGeneratePersonInstanceMaskRequest() : VNGenerateForegroundInstanceMaskRequest()
    do { try handler.perform([req]) } catch { fail("vision: \(error.localizedDescription)") }
    let ctx = CIContext(options: [.workingColorSpace: NSNull(), .outputColorSpace: NSNull()])
    func writeMask(_ ci: CIImage, _ n: Int) {
        guard let out = ctx.createCGImage(ci, from: ci.extent, format: .L8, colorSpace: CGColorSpaceCreateDeviceGray()) else { return }
        let url = URL(fileURLWithPath: "\(args[3])-\(n).png")
        guard let dst = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("cannot write") }
        CGImageDestinationAddImage(dst, out, nil)
        if !CGImageDestinationFinalize(dst) { fail("write failed") }
    }
    guard let obs = req.results?.first as? VNInstanceMaskObservation, !obs.allInstances.isEmpty else {
        // Small or far-away people: fall back to one mask of everyone.
        if args[4] == "people" {
            let pr = VNGeneratePersonSegmentationRequest(); pr.qualityLevel = .accurate; pr.outputPixelFormat = kCVPixelFormatType_OneComponent8
            try? handler.perform([pr])
            if let pb = pr.results?.first?.pixelBuffer {
                var ci = CIImage(cvPixelBuffer: pb)
                ci = ci.transformed(by: CGAffineTransform(scaleX: CGFloat(cg.width) / ci.extent.width, y: CGFloat(cg.height) / ci.extent.height))
                writeMask(ci, 0); print("{\"count\":1}"); exit(0)
            }
        }
        print("{\"count\":0}"); exit(0)
    }
    var n = 0
    for inst in obs.allInstances.sorted() {
        guard let pb = try? obs.generateScaledMaskForImage(forInstances: IndexSet(integer: inst), from: handler) else { continue }
        writeMask(CIImage(cvPixelBuffer: pb), n)
        n += 1
    }
    print("{\"count\":\(n)}")

default:
    fail("unknown command \(cmd)")
}
