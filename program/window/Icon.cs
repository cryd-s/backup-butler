// A small tool of the build (B1, AD24): makes the .ico of the window from web/public/icon.png, with PNG entries of
// 16, 20, 24, 32, 40, 48, 64 and 256 px, scaled with high quality. program/window/build.ts translates it with the same
// csc and runs it; no .ico lies in the repository.
//
//   Icon.exe <png> <ico>

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

static class IconTool
{
    static readonly int[] Sizes = { 16, 20, 24, 32, 40, 48, 64, 256 };

    static int Main(string[] args)
    {
        if (args.Length != 2)
        {
            Console.Error.WriteLine("Aufruf: Icon.exe <png> <ico>");
            return 2;
        }
        var images = new List<byte[]>();
        using (var source = new Bitmap(args[0]))
        {
            foreach (int size in Sizes) images.Add(Scaled(source, size));
        }
        using (var output = new BinaryWriter(File.Create(args[1])))
        {
            // ICONDIR, then one ICONDIRENTRY per image, then the images (PNG data, as Windows Vista and later read it).
            output.Write((ushort)0);
            output.Write((ushort)1);
            output.Write((ushort)images.Count);
            int offset = 6 + 16 * images.Count;
            for (int i = 0; i < images.Count; i++)
            {
                int size = Sizes[i];
                output.Write((byte)(size >= 256 ? 0 : size));
                output.Write((byte)(size >= 256 ? 0 : size));
                output.Write((byte)0);
                output.Write((byte)0);
                output.Write((ushort)1);
                output.Write((ushort)32);
                output.Write(images[i].Length);
                output.Write(offset);
                offset += images[i].Length;
            }
            foreach (byte[] image in images) output.Write(image);
        }
        return 0;
    }

    static byte[] Scaled(Bitmap source, int size)
    {
        using (var bitmap = new Bitmap(size, size, PixelFormat.Format32bppArgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap))
            using (var attributes = new ImageAttributes())
            {
                graphics.CompositingMode = CompositingMode.SourceCopy;
                graphics.CompositingQuality = CompositingQuality.HighQuality;
                graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                graphics.SmoothingMode = SmoothingMode.HighQuality;
                graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                // No seam of the background at the edges.
                attributes.SetWrapMode(WrapMode.TileFlipXY);
                graphics.DrawImage(source, new Rectangle(0, 0, size, size), 0, 0, source.Width, source.Height, GraphicsUnit.Pixel, attributes);
            }
            using (var data = new MemoryStream())
            {
                bitmap.Save(data, ImageFormat.Png);
                return data.ToArray();
            }
        }
    }
}
