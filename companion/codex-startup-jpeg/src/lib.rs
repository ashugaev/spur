use image::codecs::jpeg::JpegEncoder;
use std::io::{self, Cursor, Write};
use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::JpegDecoder;

const EDGE_LIMIT: usize = 6_000;
const SOURCE_PIXELS: usize = 4096 * 4096;
const TARGET_PIXELS: usize = 3200 * 3200;
const UPLOAD_BYTES: usize = 5 * 1024 * 1024;
const PREPARED_BYTES: usize = 32 * 1024 * 1024;
const PREPARED_WEBP_BYTES: usize = 40 * 1024 * 1024;

fn rgb_len(width: usize, height: usize, max_pixels: usize) -> Option<usize> {
    if width == 0 || height == 0 || width > EDGE_LIMIT || height > EDGE_LIMIT {
        return None;
    }
    let pixels = width * height;
    (pixels <= max_pixels).then_some(pixels * 3)
}

#[no_mangle]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    if size == 0 || size > SOURCE_PIXELS * 4 {
        return core::ptr::null_mut();
    }
    let mut bytes = Vec::<u8>::new();
    if bytes.try_reserve_exact(size).is_err() {
        return core::ptr::null_mut();
    }
    bytes.resize(size, 0);
    Box::into_raw(bytes.into_boxed_slice()).cast()
}

// The fixed worker checks allocation ranges before passing pointers to the ABI.
#[no_mangle]
pub unsafe extern "C" fn free(pointer: *mut u8, size: usize) {
    drop(Box::from_raw(core::ptr::slice_from_raw_parts_mut(pointer, size)));
}

#[no_mangle]
pub unsafe extern "C" fn decode(
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_len: usize,
    width: usize,
    height: usize,
) -> i32 {
    if input_len == 0 || input_len > UPLOAD_BYTES
        || rgb_len(width, height, SOURCE_PIXELS) != Some(output_len) {
        return 0;
    }
    let bytes = core::slice::from_raw_parts(input, input_len);
    let options = DecoderOptions::default()
        .set_strict_mode(true)
        .set_max_width(width)
        .set_max_height(height)
        .jpeg_set_out_colorspace(ColorSpace::RGB);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(bytes), options);
    if decoder.decode_headers().is_err() || decoder.dimensions() != Some((width, height)) {
        return 0;
    }
    i32::from(decoder.decode_into(core::slice::from_raw_parts_mut(output, output_len)).is_ok())
}

struct Compare<'a>(&'a [u8]);

#[no_mangle]
pub unsafe extern "C" fn decode_webp(
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_len: usize,
    width: usize,
    height: usize,
    prepared: u32,
) -> i32 {
    let (max_bytes, max_pixels) = match prepared {
        0 => (UPLOAD_BYTES, SOURCE_PIXELS),
        1 => (PREPARED_WEBP_BYTES, TARGET_PIXELS),
        _ => return 0,
    };
    if input_len == 0 || input_len > max_bytes || rgb_len(width, height, max_pixels).is_none() {
        return 0;
    }
    let pixels = width * height;
    if output_len != pixels * 4 {
        return 0;
    }
    let bytes = core::slice::from_raw_parts(input, input_len);
    let Ok(mut decoder) = image_webp::WebPDecoder::new(Cursor::new(bytes)) else {
        return 0;
    };
    decoder.set_memory_limit(96 * 1024 * 1024);
    if decoder.is_animated() || decoder.dimensions() != (width as u32, height as u32) {
        return 0;
    }
    let output = core::slice::from_raw_parts_mut(output, output_len);
    if decoder.has_alpha() {
        return i32::from(decoder.read_image(output).is_ok());
    }
    if decoder.read_image(&mut output[..pixels * 3]).is_err() {
        return 0;
    }
    for index in (0..pixels).rev() {
        output.copy_within(index * 3..index * 3 + 3, index * 4);
        output[index * 4 + 3] = 255;
    }
    1
}

impl Write for Compare<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if !self.0.starts_with(bytes) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.0 = &self.0[bytes.len()..];
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[no_mangle]
pub unsafe extern "C" fn encode_matches(
    rgb: *const u8,
    rgb_size: usize,
    prepared: *const u8,
    prepared_size: usize,
    width: usize,
    height: usize,
) -> i32 {
    if prepared_size == 0 || prepared_size > PREPARED_BYTES
        || rgb_len(width, height, TARGET_PIXELS) != Some(rgb_size) {
        return 0;
    }
    let mut output = Compare(core::slice::from_raw_parts(prepared, prepared_size));
    let encoded = JpegEncoder::new_with_quality(&mut output, 85).encode(
        core::slice::from_raw_parts(rgb, rgb_size),
        width as u32,
        height as u32,
        image::ExtendedColorType::Rgb8,
    );
    i32::from(encoded.is_ok() && output.0.is_empty())
}
