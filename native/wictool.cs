// Silverline's Windows image helper (Windows Imaging Component through WPF; no downloads needed).
// Built by native/build.js with the C# compiler that ships with Windows (.NET Framework 4).
//
//   wictool thumb <raw> <out.jpg> <maxPx>        thumbnail via Microsoft's Raw Image Extension
//   wictool thumbslrw <in.slrw> <out.jpg>        thumbnail from LibRaw pixels (codec fallback)
//   wictool encode <in.bin> <out> <jpeg|png|tiff> <quality 0..1> <8|16> [key=value ...]
//   wictool meta <image>                         prints {"make":..,"model":..,"iso":..} as JSON
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

static class WicTool
{
    static int Fail(string msg) { Console.Error.WriteLine(msg); return 1; }

    [STAThread]
    static int Main(string[] a)
    {
        try
        {
            if (a.Length < 2) return Fail("usage: wictool thumb|thumbslrw|encode|meta ...");
            switch (a[0])
            {
                case "thumb": return Thumb(a[1], a[2], int.Parse(a[3]));
                case "thumbslrw": return ThumbSlrw(a[1], a[2]);
                case "encode": return Encode(a);
                case "meta": return Meta(a[1]);
            }
            return Fail("unknown command " + a[0]);
        }
        catch (Exception e) { return Fail(e.Message); }
    }

    static ushort Orientation(BitmapFrame f)
    {
        try
        {
            var m = f.Metadata as BitmapMetadata;
            if (m == null) return 1;
            object o = m.GetQuery("System.Photo.Orientation");
            return o == null ? (ushort)1 : Convert.ToUInt16(o);
        }
        catch { return 1; }
    }

    static BitmapSource Upright(BitmapSource s, ushort orient)
    {
        double deg = orient == 6 ? 90 : orient == 8 ? 270 : orient == 3 ? 180 : 0;
        return deg == 0 ? s : new TransformedBitmap(s, new RotateTransform(deg));
    }

    static BitmapSource Fit(BitmapSource s, int maxPx)
    {
        double k = Math.Min(1.0, (double)maxPx / Math.Max(s.PixelWidth, s.PixelHeight));
        return k >= 1 ? s : new TransformedBitmap(s, new ScaleTransform(k, k));
    }

    static void SaveJpeg(BitmapSource s, string path, int quality)
    {
        var enc = new JpegBitmapEncoder { QualityLevel = quality };
        enc.Frames.Add(BitmapFrame.Create(new FormatConvertedBitmap(s, PixelFormats.Bgr24, null, 0)));
        using (var fs = File.Create(path)) enc.Save(fs);
    }

    static int Thumb(string raw, string outPath, int maxPx)
    {
        var dec = BitmapDecoder.Create(new Uri(Path.GetFullPath(raw)), BitmapCreateOptions.DelayCreation, BitmapCacheOption.None);
        var frame = dec.Frames[0];
        BitmapSource src = frame.Thumbnail;
        if (src == null || Math.Max(src.PixelWidth, src.PixelHeight) < maxPx * 0.6) src = dec.Preview ?? src;
        if (src == null) src = frame;
        SaveJpeg(Fit(Upright(src, Orientation(frame)), maxPx), outPath, 85);
        return 0;
    }

    static float Half(ushort h)
    {
        int s = (h >> 15) & 1, e = (h >> 10) & 31, m = h & 1023;
        float v = e == 0 ? m / 1024f * 6.103515625e-5f : e == 31 ? 1f : (1 + m / 1024f) * (float)Math.Pow(2, e - 15);
        return s == 1 ? -v : v;
    }

    static int ThumbSlrw(string inPath, string outPath)
    {
        byte[] d = File.ReadAllBytes(inPath);
        int w = BitConverter.ToInt32(d, 4), h = BitConverter.ToInt32(d, 8);
        var px = new byte[w * h * 3];
        for (int i = 0; i < w * h; i++)
            for (int c = 0; c < 3; c++)
            {
                float v = Half(BitConverter.ToUInt16(d, 12 + (i * 4 + c) * 2)) * 2.2f; // rough brighten
                v = v <= 0 ? 0 : v >= 1 ? 1 : (float)Math.Pow(v, 1 / 2.2);
                px[i * 3 + (2 - c)] = (byte)(v * 255 + 0.5f);
            }
        SaveJpeg(BitmapSource.Create(w, h, 96, 96, PixelFormats.Bgr24, null, px, w * 3), outPath, 85);
        return 0;
    }

    static int Encode(string[] a)
    {
        string inPath = a[1], outPath = a[2], fmt = a[3];
        double q = double.Parse(a[4], CultureInfo.InvariantCulture);
        byte[] d = File.ReadAllBytes(inPath);
        if (Encoding.ASCII.GetString(d, 0, 4) != "SLPX") return Fail("bad pixel file");
        int w = BitConverter.ToInt32(d, 4), h = BitConverter.ToInt32(d, 8), bits = BitConverter.ToInt32(d, 12);
        BitmapSource img;
        if (bits == 16)
        {
            // RGBA 16-bit little-endian → RGB48
            var px = new byte[w * h * 6];
            for (int i = 0, n = w * h; i < n; i++) Buffer.BlockCopy(d, 16 + i * 8, px, i * 6, 6);
            img = BitmapSource.Create(w, h, 96, 96, PixelFormats.Rgb48, null, px, w * 6);
        }
        else
        {
            var px = new byte[w * h * 3];
            for (int i = 0, n = w * h; i < n; i++)
            {
                int o = 16 + i * 4;
                px[i * 3] = d[o + 2]; px[i * 3 + 1] = d[o + 1]; px[i * 3 + 2] = d[o];
            }
            img = BitmapSource.Create(w, h, 96, 96, PixelFormats.Bgr24, null, px, w * 3);
        }
        var kv = new Dictionary<string, string>();
        for (int i = 6; i < a.Length; i++) { int e = a[i].IndexOf('='); if (e > 0) kv[a[i].Substring(0, e)] = a[i].Substring(e + 1); }

        BitmapEncoder enc;
        BitmapMetadata meta = null;
        if (fmt == "png") enc = new PngBitmapEncoder();
        else if (fmt == "tiff") { enc = new TiffBitmapEncoder { Compression = TiffCompressOption.Zip }; meta = new BitmapMetadata("tiff"); }
        else { enc = new JpegBitmapEncoder { QualityLevel = Math.Max(1, Math.Min(100, (int)Math.Round(q * 100))) }; meta = new BitmapMetadata("jpg"); }
        if (meta != null) FillMeta(meta, kv);
        enc.Frames.Add(BitmapFrame.Create(img, null, meta, null));
        using (var fs = File.Create(outPath)) enc.Save(fs);
        Console.Write("{\"ok\":true}");
        return 0;
    }

    static void Try(Action f) { try { f(); } catch { } }

    static void FillMeta(BitmapMetadata m, Dictionary<string, string> kv)
    {
        string v; var ci = CultureInfo.InvariantCulture;
        Try(() => m.ApplicationName = "Silverline");
        if (kv.TryGetValue("make", out v)) { string x = v; Try(() => m.CameraManufacturer = x); }
        if (kv.TryGetValue("model", out v)) { string x = v; Try(() => m.CameraModel = x); }
        if (kv.TryGetValue("iso", out v)) { ushort x = (ushort)double.Parse(v, ci); Try(() => m.SetQuery("System.Photo.ISOSpeed", x)); }
        if (kv.TryGetValue("exposure", out v)) { double x = double.Parse(v, ci); Try(() => m.SetQuery("System.Photo.ExposureTime", x)); }
        if (kv.TryGetValue("fnumber", out v)) { double x = double.Parse(v, ci); Try(() => m.SetQuery("System.Photo.FNumber", x)); }
        if (kv.TryGetValue("focal", out v)) { double x = double.Parse(v, ci); Try(() => m.SetQuery("System.Photo.FocalLength", x)); }
        if (kv.TryGetValue("lens", out v)) { string x = v; Try(() => m.SetQuery("System.Photo.LensModel", x)); }
        if (kv.TryGetValue("date", out v))
        {
            DateTime t;
            if (DateTime.TryParseExact(v, "yyyy:MM:dd HH:mm:ss", ci, DateTimeStyles.None, out t)) Try(() => m.DateTaken = t.ToString("G", ci));
        }
    }

    static string Js(object o) { return o == null ? "null" : "\"" + o.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    static int Meta(string file)
    {
        var dec = BitmapDecoder.Create(new Uri(Path.GetFullPath(file)), BitmapCreateOptions.DelayCreation, BitmapCacheOption.None);
        var f = dec.Frames[0];
        var m = f.Metadata as BitmapMetadata;
        Func<string, object> q = (k) => { try { return m == null ? null : m.GetQuery(k); } catch { return null; } };
        string make = null, model = null;
        try { make = m.CameraManufacturer; model = m.CameraModel; } catch { }
        Console.Write("{\"width\":" + f.PixelWidth + ",\"height\":" + f.PixelHeight + ",\"bitsPerSample\":" + (f.Format.BitsPerPixel >= 48 ? 16 : 8) + ",\"make\":" + Js(make) + ",\"model\":" + Js(model) +
            ",\"iso\":" + Js(q("System.Photo.ISOSpeed")) + ",\"exposure\":" + Js(q("System.Photo.ExposureTime")) +
            ",\"fnumber\":" + Js(q("System.Photo.FNumber")) + ",\"lens\":" + Js(q("System.Photo.LensModel")) + "}");
        return 0;
    }
}
