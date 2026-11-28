#![cfg_attr(not(target_os = "windows"), allow(dead_code))]
//! Windows clipboard binary formats, kept free of Win32 calls so the encoding
//! and decoding are plain data transforms with unit tests on every platform.
//!
//! - `CF_HDROP` payload: a `DROPFILES` header followed by a UTF-16LE list of
//!   NUL-terminated paths and one extra NUL (the format Explorer's Copy writes
//!   and paste reads).
//! - `Preferred DropEffect`: a `DWORD` telling Explorer whether a drop/paste
//!   copies (1) or moves (2) the entries.
//! - `CF_DIB`: a `BITMAPINFOHEADER` plus pixel rows, bottom-up unless the
//!   height is negative. Screenshots and "Copy image" put this on the
//!   clipboard; only the common uncompressed layouts are decoded.

use std::path::PathBuf;

/// Size of `DROPFILES` (pFiles: DWORD, pt: POINT = 2 LONGs, fNC: BOOL, fWide: BOOL).
pub(super) const DROPFILES_HEADER_LEN: usize = 20;
/// `DROPEFFECT_COPY`: Explorer copies the entries instead of moving them.
pub(super) const DROP_EFFECT_COPY: u32 = 1;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum HdropError {
    /// The header or the string list ends before it is complete.
    Truncated,
    /// A pre-Windows 2000 ANSI list; never produced by current Windows.
    LegacyAnsi,
    /// The list holds no usable path.
    Empty,
}

/// A `CF_HDROP` payload for `paths`: header, UTF-16 paths, double NUL.
pub(super) fn hdrop_blob(paths: &[&std::path::Path]) -> Vec<u8> {
    let mut units: Vec<u16> = Vec::new();
    for path in paths {
        units.extend(path.to_string_lossy().encode_utf16());
        units.push(0);
    }
    // The list always ends with a NUL, even when it is empty.
    units.push(0);
    let mut blob = Vec::with_capacity(DROPFILES_HEADER_LEN + units.len() * 2);
    blob.extend_from_slice(&(DROPFILES_HEADER_LEN as u32).to_le_bytes()); // pFiles
    blob.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    blob.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    blob.extend_from_slice(&0i32.to_le_bytes()); // fNC
    blob.extend_from_slice(&1i32.to_le_bytes()); // fWide
    for unit in units {
        blob.extend_from_slice(&unit.to_le_bytes());
    }
    blob
}

/// Paths in a `CF_HDROP` payload. Empty entries are skipped and order is kept.
pub(super) fn paths_from_hdrop(blob: &[u8]) -> Result<Vec<PathBuf>, HdropError> {
    if blob.len() < DROPFILES_HEADER_LEN {
        return Err(HdropError::Truncated);
    }
    let offset = u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]]) as usize;
    let wide = i32::from_le_bytes([blob[16], blob[17], blob[18], blob[19]]) != 0;
    if !wide {
        return Err(HdropError::LegacyAnsi);
    }
    if offset < DROPFILES_HEADER_LEN || offset > blob.len() {
        return Err(HdropError::Truncated);
    }
    let raw = &blob[offset..];
    if raw.len() % 2 != 0 {
        return Err(HdropError::Truncated);
    }
    let units: Vec<u16> = raw
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let mut paths = Vec::new();
    let mut start = 0;
    for (index, unit) in units.iter().enumerate() {
        if *unit != 0 {
            continue;
        }
        let text = String::from_utf16_lossy(&units[start..index]);
        start = index + 1;
        if text.is_empty() {
            continue;
        }
        paths.push(PathBuf::from(text));
    }
    // A list whose last string has no terminator is truncated, not valid.
    if start != units.len() {
        return Err(HdropError::Truncated);
    }
    if paths.is_empty() {
        return Err(HdropError::Empty);
    }
    Ok(paths)
}

/// `Preferred DropEffect` payload (one little-endian DWORD).
pub(super) fn drop_effect_blob(effect: u32) -> Vec<u8> {
    effect.to_le_bytes().to_vec()
}

/// The effect stored in a `Preferred DropEffect` payload; unknown sizes read
/// as 0 (`DROPEFFECT_NONE`), which Explorer treats as "the default".
pub(super) fn drop_effect_from_blob(blob: &[u8]) -> u32 {
    if blob.len() < 4 {
        return 0;
    }
    u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]])
}

/// Decoded uncompressed bitmap: top-down RGBA, 8 bits per channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Larger bitmaps are rejected rather than allocated (8192 x 8192 RGBA = 256 MB).
const MAX_BITMAP_SIDE: i64 = 8192;
const MAX_BITMAP_BYTES: usize = 256 * 1024 * 1024;

const BI_RGB: u32 = 0;
const BI_BITFIELDS: u32 = 3;

fn overflow(what: &str) -> String {
    format!("剪贴板图片格式无法读取（{what}）")
}

/// Decode a `CF_DIB`/`CF_DIBV5` payload (BITMAPINFOHEADER + palette/masks +
/// pixel rows) into top-down RGBA. Only uncompressed 24/32-bit layouts are
/// accepted; anything else is an error the caller reports as a toast.
pub(super) fn decode_dib(bytes: &[u8]) -> Result<Bitmap, String> {
    if bytes.len() < 40 {
        return Err(overflow("头部不足"));
    }
    let header_len = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if header_len < 40 || header_len > bytes.len() {
        return Err(overflow("头部长度异常"));
    }
    let width = i32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let height = i32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let bit_count = u16::from_le_bytes([bytes[14], bytes[15]]) as u32;
    let compression = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    if width <= 0 || width.abs() > MAX_BITMAP_SIDE as i32 || height == 0 || height.unsigned_abs() > MAX_BITMAP_SIDE as u32 {
        return Err(overflow("尺寸超出范围"));
    }
    let width = width as u32;
    let height = height.unsigned_abs();
    let bytes_per_pixel = match (bit_count, compression) {
        (24, BI_RGB) => 3,
        (32, BI_RGB) | (32, BI_BITFIELDS) => 4,
        _ => return Err(overflow("暂不支持该颜色深度或压缩方式")),
    };
    // BI_BITFIELDS masks: inside a V4/V5 header, or three DWORDs right after a
    // plain BITMAPINFOHEADER. Default to the conventional BGRA layout.
    let masks = if compression == BI_BITFIELDS {
        let start = if header_len >= 52 { 40 } else { header_len };
        if start + 12 > bytes.len() {
            return Err(overflow("颜色掩码缺失"));
        }
        let read = |at: usize| u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
        Some((read(start), read(start + 4), read(start + 8)))
    } else {
        None
    };
    let pixel_start = if compression == BI_BITFIELDS && header_len < 52 {
        header_len + 12
    } else {
        header_len
    };
    let stride = ((width as usize * bytes_per_pixel + 3) / 4) * 4;
    let needed = stride
        .checked_mul(height as usize)
        .ok_or_else(|| overflow("像素数据过大"))?;
    if needed > MAX_BITMAP_BYTES || pixel_start + needed > bytes.len() {
        return Err(overflow("像素数据不完整"));
    }
    let top_down = (i32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]])) < 0;
    let mut rgba = vec![0u8; width as usize * height as usize * 4];
    let mut has_alpha = false;
    for row in 0..height as usize {
        let src_row = if top_down { row } else { height as usize - 1 - row };
        let src = pixel_start + src_row * stride;
        let dst = row * width as usize * 4;
        for column in 0..width as usize {
            let px = src + column * bytes_per_pixel;
            let (blue, green, red, alpha) = if compression == BI_BITFIELDS {
                let (red_mask, green_mask, blue_mask) = masks.unwrap_or((0x00ff_0000, 0x0000_ff00, 0x0000_00ff));
                let word = u32::from_le_bytes([bytes[px], bytes[px + 1], bytes[px + 2], bytes[px + 3]]);
                (
                    scale_channel(word & blue_mask, blue_mask),
                    scale_channel(word & green_mask, green_mask),
                    scale_channel(word & red_mask, red_mask),
                    255,
                )
            } else if bytes_per_pixel == 4 {
                (bytes[px], bytes[px + 1], bytes[px + 2], bytes[px + 3])
            } else {
                (bytes[px], bytes[px + 1], bytes[px + 2], 255)
            };
            has_alpha |= alpha != 0 && alpha != 255;
            let at = dst + column * 4;
            rgba[at] = red;
            rgba[at + 1] = green;
            rgba[at + 2] = blue;
            rgba[at + 3] = alpha;
        }
    }
    // Screenshot DIBs carry a zero alpha channel that means "opaque": an image
    // with no varying alpha is flattened so it does not paste as transparent.
    if !has_alpha {
        for pixel in rgba.chunks_exact_mut(4) {
            pixel[3] = 255;
        }
    }
    Ok(Bitmap { width, height, rgba })
}

/// Encode a decoded bitmap as PNG (8-bit RGBA). None when the encoder fails
/// (an allocation error, not a format problem).
pub(super) fn encode_png(image: &Bitmap) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, image.width, image.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&image.rgba).ok()?;
    }
    Some(out)
}

fn scale_channel(value: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let max = mask >> shift;
    let raw = value >> shift;
    ((raw as u64 * 255 + (max as u64 / 2)) / max as u64) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn wide_paths(blob: &[u8]) -> Vec<PathBuf> {
        paths_from_hdrop(blob).unwrap()
    }

    #[test]
    fn hdrop_round_trips_paths_with_spaces_quotes_and_chinese() {
        let paths = [
            Path::new("C:\\Users\\demo\\My Notes\\a b.md"),
            Path::new("C:\\Users\\demo\\quote's \"quoted\".txt"),
            Path::new("C:\\Users\\demo\\中文 目录\\文件.txt"),
        ];
        let blob = hdrop_blob(&paths);
        assert_eq!(&blob[..4], &[20u8, 0, 0, 0]);
        assert_eq!(&blob[16..20], &[1u8, 0, 0, 0], "fWide");
        assert_eq!(wide_paths(&blob), paths.to_vec());
        // The list ends with the second NUL of the final entry.
        assert_eq!(&blob[blob.len() - 2..], &[0u8, 0]);
    }

    #[test]
    fn hdrop_keeps_order_and_skips_empty_entries() {
        let blob = hdrop_blob(&[Path::new("D:\\one.txt"), Path::new("D:\\two.txt")]);
        let decoded = wide_paths(&blob);
        assert_eq!(decoded, vec![PathBuf::from("D:\\one.txt"), PathBuf::from("D:\\two.txt")]);

        // A stray empty string between entries is not a path.
        let mut doubled = blob.clone();
        let last = doubled.len() - 2;
        doubled.splice(last..last, [0u8, 0u8]);
        assert_eq!(wide_paths(&doubled), decoded);
    }

    #[test]
    fn hdrop_rejects_truncated_or_legacy_payloads() {
        assert_eq!(paths_from_hdrop(&[0u8; 8]), Err(HdropError::Truncated));
        // An unterminated last string is truncated; a list that merely lacks
        // the conventional extra NUL is still accepted.
        let mut blob = hdrop_blob(&[Path::new("C:\\a.txt")]);
        blob.truncate(blob.len() - 2);
        assert_eq!(paths_from_hdrop(&blob), Ok(vec![PathBuf::from("C:\\a.txt")]));
        blob.truncate(blob.len() - 2);
        assert_eq!(paths_from_hdrop(&blob), Err(HdropError::Truncated));
        let mut ansi = hdrop_blob(&[Path::new("C:\\a.txt")]);
        ansi[16..20].copy_from_slice(&0i32.to_le_bytes());
        assert_eq!(paths_from_hdrop(&ansi), Err(HdropError::LegacyAnsi));
        assert_eq!(paths_from_hdrop(&hdrop_blob(&[])), Err(HdropError::Empty));
    }

    #[test]
    fn drop_effect_is_a_little_endian_dword() {
        assert_eq!(drop_effect_blob(DROP_EFFECT_COPY), vec![1, 0, 0, 0]);
        assert_eq!(drop_effect_from_blob(&drop_effect_blob(2)), 2);
        assert_eq!(drop_effect_from_blob(&[1]), 0);
        assert_eq!(drop_effect_from_blob(&[]), 0);
    }

    fn dib(width: i32, height: i32, bit_count: u16, rows: &[u8], top_down: bool) -> Vec<u8> {
        let height = if top_down { -height } else { height };
        let mut out = Vec::new();
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&bit_count.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        out.extend_from_slice(&[0u8; 16]);
        out.extend_from_slice(rows);
        out
    }

    #[test]
    fn decodes_bottom_up_24_bit_rows() {
        // 2 x 2, BGR, bottom-up: the file's first row is the image's last row.
        let rows = [0xffu8, 0x00, 0x00, /**/ 0x00, 0xff, 0x00, 0, 0, // file row 0: blue, green + pad
            0x00, 0x00, 0xff, /**/ 0xff, 0xff, 0xff, 0, 0]; // file row 1: red, white + pad
        let image = decode_dib(&dib(2, 2, 24, &rows, false)).unwrap();
        assert_eq!((image.width, image.height), (2, 2));
        assert_eq!(&image.rgba[0..4], &[255, 0, 0, 255], "top row red");
        assert_eq!(&image.rgba[4..8], &[255, 255, 255, 255], "top row white");
        assert_eq!(&image.rgba[8..12], &[0, 0, 255, 255], "bottom row blue");
        assert_eq!(&image.rgba[12..16], &[0, 255, 0, 255], "bottom row green");
    }

    #[test]
    fn decodes_top_down_32_bit_rows_and_flattens_zero_alpha() {
        let rows = [0x10u8, 0x20, 0x30, 0x00, /**/ 0x40, 0x50, 0x60, 0x00];
        let image = decode_dib(&dib(2, 1, 32, &rows, true)).unwrap();
        assert_eq!(&image.rgba, &[0x30, 0x20, 0x10, 255, 0x60, 0x50, 0x40, 255]);
    }

    #[test]
    fn keeps_a_real_alpha_channel() {
        let rows = [0x00u8, 0x00, 0x00, 0x80, /**/ 0x00, 0x00, 0x00, 0xff];
        let image = decode_dib(&dib(2, 1, 32, &rows, true)).unwrap();
        assert_eq!(image.rgba[3], 0x80);
    }

    #[test]
    fn decodes_bitfields_masks() {
        // 1 x 1 BI_BITFIELDS: masks 0x00FF0000 (red), 0x0000FF00 (green), 0x000000FF (blue).
        let mut bytes = dib(1, 1, 32, &[], true);
        bytes[16..20].copy_from_slice(&BI_BITFIELDS.to_le_bytes());
        for mask in [0x00ff_0000u32, 0x0000_ff00, 0x0000_00ff] {
            bytes.extend_from_slice(&mask.to_le_bytes());
        }
        bytes.extend_from_slice(&0x0040_2040u32.to_le_bytes()); // red = 0x40, green = 0x20, blue = 0x40
        let image = decode_dib(&bytes).unwrap();
        assert_eq!(&image.rgba, &[0x40, 0x20, 0x40, 255]);
    }

    #[test]
    fn encodes_a_png_that_decodes_back_to_the_same_pixels() {
        let image = Bitmap { width: 2, height: 1, rgba: vec![0x30, 0x20, 0x10, 255, 0x60, 0x50, 0x40, 128] };
        let bytes = encode_png(&image).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut buffer = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buffer).unwrap();
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(info.color_type, png::ColorType::Rgba);
        assert_eq!(&buffer[..info.buffer_size()], &image.rgba[..]);
    }

    #[test]
    fn rejects_unsupported_or_short_bitmaps() {
        assert!(decode_dib(&[]).is_err());
        assert!(decode_dib(&dib(1, 1, 24, &[], true)).is_err(), "no pixels");
        assert!(decode_dib(&dib(0, 1, 24, &[0; 4], true)).is_err());
        assert!(decode_dib(&dib(1, 0, 24, &[0; 4], true)).is_err());
        assert!(decode_dib(&dib(1, 1, 1, &[0; 4], true)).is_err(), "1-bit is not supported");
    }
}
