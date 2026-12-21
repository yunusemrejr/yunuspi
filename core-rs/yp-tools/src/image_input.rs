//! Which files are images, and shrinking them to what a request can carry.

use std::io::Cursor;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};

pub const SNIFF_BYTES: usize = 4100;
/// A larger file is reported as an image that could not be shrunk.
pub const MAX_INPUT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SIDE: u32 = 2000;
const MAX_ENCODED_BYTES: usize = 1_572_864;

fn be32(bytes: &[u8], at: usize) -> u64 {
    (0..4).fold(0, |value, i| {
        value << 8 | u64::from(bytes.get(at + i).copied().unwrap_or(0))
    })
}

fn le(bytes: &[u8], at: usize, width: usize) -> u64 {
    (0..width).rev().fold(0, |value, i| {
        value << 8 | u64::from(bytes.get(at + i).copied().unwrap_or(0))
    })
}

fn is_still_png(bytes: &[u8]) -> bool {
    if bytes.len() < 16 || be32(bytes, 8) != 13 || &bytes[12..16] != b"IHDR" {
        return false;
    }
    let mut at = 8;
    while at + 8 <= bytes.len() {
        match &bytes[at + 4..at + 8] {
            b"acTL" => return false,
            b"IDAT" => return true,
            _ => {}
        }
        let next = at as u64 + 12 + be32(bytes, at);
        if next > bytes.len() as u64 {
            break;
        }
        at = next as usize;
    }
    true
}

fn is_bmp(bytes: &[u8]) -> bool {
    if bytes.len() < 26 {
        return false;
    }
    let (size, pixels, header) = (le(bytes, 2, 4), le(bytes, 10, 4), le(bytes, 14, 4));
    if (size != 0 && (size < 26 || pixels >= size)) || pixels < 14 + header {
        return false;
    }
    let planes = match header {
        12 => 22,
        40..=124 if bytes.len() >= 30 => 26,
        _ => return false,
    };
    le(bytes, planes, 2) == 1 && matches!(le(bytes, planes + 2, 2), 1 | 4 | 8 | 16 | 24 | 32)
}

pub fn detect(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return (bytes.get(3) != Some(&0xf7)).then_some("image/jpeg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return is_still_png(bytes).then_some("image/png");
    }
    if bytes.starts_with(b"GIF") {
        return Some("image/gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    (bytes.starts_with(b"BM") && is_bmp(bytes)).then_some("image/bmp")
}

pub struct Processed {
    pub data: String,
    pub mime: &'static str,
    pub hints: Vec<String>,
}

/// Decodes with the EXIF orientation applied, refusing decompression bombs.
fn decode(bytes: &[u8]) -> Option<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().ok();
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    Some(DynamicImage::ImageRgba8(image.into_rgba8()))
}

fn png(image: &DynamicImage) -> Option<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

fn jpeg(image: &DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let flat = DynamicImage::ImageRgb8(image.to_rgb8());
    flat.write_with_encoder(JpegEncoder::new_with_quality(&mut out, quality))
        .ok()?;
    Some(out)
}

/// The first encoding under the budget: PNG, then JPEG at falling quality.
fn fitting(image: &DynamicImage) -> Option<(String, &'static str)> {
    let under =
        |bytes: Vec<u8>| Some(STANDARD.encode(bytes)).filter(|d| d.len() < MAX_ENCODED_BYTES);
    if let Some(data) = png(image).and_then(under) {
        return Some((data, "image/png"));
    }
    [80, 85, 70, 55, 40]
        .into_iter()
        .find_map(|quality| jpeg(image, quality).and_then(under))
        .map(|data| (data, "image/jpeg"))
}

pub fn process(bytes: &[u8], mime: &'static str, resize: bool) -> Result<Processed, &'static str> {
    const NOT_CONVERTED: &str =
        "[Image omitted: could not be converted to a supported inline image format.]";
    const NOT_RESIZED: &str =
        "[Image omitted: could not be resized below the inline image size limit.]";
    if bytes.len() as u64 >= MAX_INPUT_BYTES {
        return Err(NOT_RESIZED);
    }
    let mut hints = Vec::new();
    let converted;
    let (bytes, mime) = if mime == "image/bmp" {
        converted = decode(bytes)
            .and_then(|image| png(&image))
            .ok_or(NOT_CONVERTED)?;
        hints.push("[Image converted from image/bmp to image/png.]".to_owned());
        (converted.as_slice(), "image/png")
    } else {
        (bytes, mime)
    };
    let as_is = |hints| Processed {
        data: STANDARD.encode(bytes),
        mime,
        hints,
    };
    if !resize {
        return Ok(as_is(hints));
    }
    let image = decode(bytes).ok_or(NOT_RESIZED)?;
    let (width, height) = (image.width(), image.height());
    if width <= MAX_SIDE && height <= MAX_SIDE && bytes.len().div_ceil(3) * 4 < MAX_ENCODED_BYTES {
        return Ok(as_is(hints));
    }
    let scaled =
        |side: u32, by: u32| (f64::from(side) * f64::from(MAX_SIDE) / f64::from(by)).round() as u32;
    let (mut w, mut h) = (width, height);
    if w > MAX_SIDE {
        (w, h) = (MAX_SIDE, scaled(h, w));
    }
    if h > MAX_SIDE {
        (w, h) = (scaled(w, h), MAX_SIDE);
    }
    w = w.max(1);
    h = h.max(1);
    loop {
        let candidate = image.resize_exact(w, h, FilterType::Lanczos3);
        if let Some((data, mime)) = fitting(&candidate) {
            // A conversion hint names what is attached, which may now be JPEG.
            for hint in &mut hints {
                *hint = format!("[Image converted from image/bmp to {mime}.]");
            }
            let scale = f64::from(width) / f64::from(w);
            hints.push(format!(
                "[Image: original {width}x{height}, displayed at {w}x{h}. Multiply coordinates by {scale:.2} to map to original image.]"
            ));
            return Ok(Processed { data, mime, hints });
        }
        if w <= 1 && h <= 1 {
            return Err(NOT_RESIZED);
        }
        let smaller = |side: u32| (side * 3 / 4).max(1);
        (w, h) = (smaller(w), smaller(h));
    }
}
