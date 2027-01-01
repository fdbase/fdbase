//! Pure-Rust lightweight PDF parser verifying `%PDF-` magic header, `/Type /Page`
//! boundaries, and `(...) Tj` / `[...] TJ` text operators with normalized BBox output.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io::Read;

use flate2::read::{DeflateDecoder, ZlibDecoder};

use crate::docir::{
    DocFormat, DocIr, DocIrChunk, MAX_ARCHIVE_BYTES, MAX_UNCOMPRESSED_BYTES, OfficeError,
    OfficeResult, sha256_hex,
};

const DEFAULT_MEDIA_BOX: [f32; 4] = [0.0, 0.0, 612.0, 792.0];
const MAX_PDF_OBJECTS: usize = 50_000;
const MAX_PDF_TOKENS: usize = 500_000;

#[derive(Debug, Clone)]
struct PdfObject {
    obj_num: u32,
    body: Vec<u8>,
}

#[derive(Debug, Clone)]
struct PageInfo {
    page_no: u32,
    media_box: [f32; 4],
    content_refs: Vec<u32>,
}

#[derive(Debug, Clone)]
struct TextRun {
    text: String,
    x: f32,
    y: f32,
    font_size: f32,
}

/// Parses a PDF byte slice into a normalized [`DocIr`].
///
/// Enforces `%PDF-` magic header validation, size limit (`MAX_ARCHIVE_BYTES`),
/// `/Type /Page` page boundary extraction, and `Tj`/`TJ` text operator decoding.
pub fn parse_pdf(bytes: &[u8]) -> OfficeResult<DocIr> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(OfficeError::ArchiveTooLarge {
            actual: bytes.len(),
            max: MAX_ARCHIVE_BYTES,
        });
    }

    verify_pdf_magic(bytes)?;
    let sha256 = sha256_hex(bytes);

    let objects = extract_indirect_objects(bytes);
    if objects.is_empty() {
        return Err(OfficeError::InvalidFormat(
            "PDF payload contains no valid indirect objects".to_string(),
        ));
    }

    let mut obj_map: BTreeMap<u32, &[u8]> = BTreeMap::new();
    for obj in &objects {
        obj_map.insert(obj.obj_num, obj.body.as_slice());
    }

    let metadata_title = extract_info_title(&objects);
    let pages = extract_pages(&objects);

    let mut headings = Vec::new();
    let mut chunks = Vec::new();
    let mut inferred_title: Option<String> = None;
    let mut remaining_decompressed_budget = MAX_UNCOMPRESSED_BYTES;

    if !pages.is_empty() {
        for page in &pages {
            let mut page_runs = Vec::new();
            for content_id in &page.content_refs {
                if let Some(obj_body) = obj_map.get(content_id)
                    && let Some(stream) =
                        extract_pdf_stream(obj_body, &mut remaining_decompressed_budget, true)?
                {
                    page_runs.extend(parse_content_stream(&stream));
                }
            }
            emit_page_chunks(
                page.page_no,
                page.media_box,
                &page_runs,
                &mut headings,
                &mut chunks,
                &mut inferred_title,
            );
        }
    } else {
        // Fallback for minimal PDFs without explicit `/Type /Page` dictionaries:
        // scan content streams in object order as page 1.
        let mut runs = Vec::new();
        let mut unsupported_filter_err: Option<OfficeError> = None;
        for obj in &objects {
            match extract_pdf_stream(&obj.body, &mut remaining_decompressed_budget, false) {
                Ok(Some(stream)) => runs.extend(parse_content_stream(&stream)),
                Ok(None) => {}
                Err(err @ OfficeError::ArchiveTooLarge { .. }) => return Err(err),
                Err(err) => {
                    if unsupported_filter_err.is_none() {
                        unsupported_filter_err = Some(err);
                    }
                }
            }
        }
        emit_page_chunks(
            1,
            DEFAULT_MEDIA_BOX,
            &runs,
            &mut headings,
            &mut chunks,
            &mut inferred_title,
        );
        if chunks.is_empty()
            && let Some(err) = unsupported_filter_err
        {
            return Err(err);
        }
    }

    let page_count = u32::try_from(pages.len().max(1)).unwrap_or(1);
    let title = metadata_title
        .or(inferred_title)
        .or_else(|| chunks.first().map(|c| c.text.clone()))
        .unwrap_or_default();

    Ok(DocIr {
        format: DocFormat::Pdf,
        title,
        page_count,
        headings,
        tables: Vec::new(),
        chunks,
        markdown_summary: String::new(),
        sha256,
    }
    .finalize())
}

/// Verifies that `bytes` starts with a genuine `%PDF-X.Y` magic header.
pub fn verify_pdf_magic(bytes: &[u8]) -> OfficeResult<()> {
    if bytes.len() < 8 || !bytes.starts_with(b"%PDF-") {
        return Err(OfficeError::InvalidMagic(
            "expected '%PDF-' magic header at byte 0".to_string(),
        ));
    }
    let major = bytes[5];
    let dot = bytes[6];
    let minor = bytes[7];
    if !(major == b'1' || major == b'2') || dot != b'.' || !minor.is_ascii_digit() {
        return Err(OfficeError::InvalidMagic(
            "malformed PDF version header (expected %PDF-1.x or %PDF-2.x)".to_string(),
        ));
    }
    Ok(())
}

fn emit_page_chunks(
    page_no: u32,
    media_box: [f32; 4],
    runs: &[TextRun],
    headings: &mut Vec<String>,
    chunks: &mut Vec<DocIrChunk>,
    inferred_title: &mut Option<String>,
) {
    let mut current_heading: Vec<String> = Vec::new();
    let page_w = (media_box[2] - media_box[0]).max(1.0);
    let page_h = (media_box[3] - media_box[1]).max(1.0);

    for run in runs {
        let trimmed = run.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if run.font_size >= 14.0 {
            headings.push(trimmed.to_string());
            current_heading = vec![trimmed.to_string()];
            if inferred_title.is_none() {
                *inferred_title = Some(trimmed.to_string());
            }
        }

        let char_w = (run.font_size * 0.5).max(4.0);
        let est_width = (trimmed.chars().count() as f32) * char_w;
        let x0 = ((run.x - media_box[0]) / page_w).clamp(0.0, 0.99);
        let x1 = ((run.x + est_width - media_box[0]) / page_w).clamp(x0 + 0.01, 1.0);
        // Convert PDF bottom-left origin Y to top-down normalized [0.0, 1.0].
        let top_y = media_box[3] - (run.y + run.font_size);
        let bottom_y = media_box[3] - run.y;
        let y0 = (top_y / page_h).clamp(0.0, 0.99);
        let y1 = (bottom_y / page_h).clamp(y0 + 0.01, 1.0);

        let chunk_index = chunks.len();
        chunks.push(DocIrChunk {
            chunk_index,
            page_no,
            block_index: 0,
            locator: String::new(),
            heading_path: current_heading.clone(),
            bbox: [x0, y0, x1, y1],
            text: trimmed.to_string(),
        });
    }
}

fn extract_indirect_objects(bytes: &[u8]) -> Vec<PdfObject> {
    let mut objects = Vec::new();
    let len = bytes.len();
    let mut pos = 0;

    while pos < len && objects.len() < MAX_PDF_OBJECTS {
        // Look for `<num> <gen> obj` starting on a token boundary.
        if bytes[pos].is_ascii_digit()
            && (pos == 0 || is_pdf_whitespace(bytes[pos - 1]))
            && let Some((obj_num, after_obj_kw)) = parse_obj_header(bytes, pos)
            && let Some(end_offset) = find_subslice(&bytes[after_obj_kw..], b"endobj")
        {
            let body = bytes[after_obj_kw..after_obj_kw + end_offset].to_vec();
            objects.push(PdfObject { obj_num, body });
            pos = after_obj_kw + end_offset + b"endobj".len();
            continue;
        }
        pos += 1;
    }

    objects
}

fn parse_obj_header(bytes: &[u8], start: usize) -> Option<(u32, usize)> {
    let mut i = start;
    let num_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == num_start {
        return None;
    }
    let obj_num = std::str::from_utf8(&bytes[num_start..i])
        .ok()?
        .parse::<u32>()
        .ok()?;

    let ws1 = i;
    while i < bytes.len() && is_pdf_whitespace(bytes[i]) {
        i += 1;
    }
    if i == ws1 {
        return None;
    }

    let gen_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == gen_start {
        return None;
    }

    let ws2 = i;
    while i < bytes.len() && is_pdf_whitespace(bytes[i]) {
        i += 1;
    }
    if i == ws2 {
        return None;
    }

    if bytes[i..].starts_with(b"obj") {
        let after = i + 3;
        if after == bytes.len() || is_pdf_whitespace(bytes[after]) || bytes[after] == b'<' {
            return Some((obj_num, after));
        }
    }
    None
}

fn extract_pages(objects: &[PdfObject]) -> Vec<PageInfo> {
    let mut pages = Vec::new();
    for obj in objects {
        let header_slice = match find_subslice(&obj.body, b"stream") {
            Some(idx) => &obj.body[..idx],
            None => &obj.body[..],
        };
        if !is_page_object_dict(header_slice) {
            continue;
        }
        let media_box = parse_media_box(header_slice).unwrap_or(DEFAULT_MEDIA_BOX);
        let content_refs = parse_contents_refs(header_slice);
        let page_no = u32::try_from(pages.len() + 1).unwrap_or(u32::MAX);
        pages.push(PageInfo {
            page_no,
            media_box,
            content_refs,
        });
    }
    pages
}

/// Returns true if `dict` contains `/Type /Page` (and NOT `/Type /Pages` or `/Type /PageLabel`).
fn is_page_object_dict(dict: &[u8]) -> bool {
    let mut pos = 0;
    while let Some(rel) = find_subslice(&dict[pos..], b"/Type") {
        let mut i = pos + rel + b"/Type".len();
        while i < dict.len() && is_pdf_whitespace(dict[i]) {
            i += 1;
        }
        if dict[i..].starts_with(b"/Page") {
            let after = i + b"/Page".len();
            if after == dict.len() || is_pdf_delimiter_or_ws(dict[after]) {
                return true;
            }
        }
        pos = pos + rel + 1;
    }
    false
}

fn parse_media_box(dict: &[u8]) -> Option<[f32; 4]> {
    let idx = find_subslice(dict, b"/MediaBox")?;
    let rest = &dict[idx + b"/MediaBox".len()..];
    let open = rest.iter().position(|&b| b == b'[')?;
    let after_open = &rest[open + 1..];
    let close = after_open.iter().position(|&b| b == b']')?;
    let inner = std::str::from_utf8(&after_open[..close]).ok()?;
    let nums: Vec<f32> = inner
        .split_whitespace()
        .filter_map(|tok| tok.parse::<f32>().ok())
        .collect();
    if nums.len() >= 4 {
        Some([nums[0], nums[1], nums[2], nums[3]])
    } else {
        None
    }
}

fn parse_contents_refs(dict: &[u8]) -> Vec<u32> {
    let Some(idx) = find_subslice(dict, b"/Contents") else {
        return Vec::new();
    };
    let mut i = idx + b"/Contents".len();
    while i < dict.len() && is_pdf_whitespace(dict[i]) {
        i += 1;
    }
    if i >= dict.len() {
        return Vec::new();
    }

    if dict[i] == b'[' {
        let after = &dict[i + 1..];
        let Some(close) = after.iter().position(|&b| b == b']') else {
            return Vec::new();
        };
        return parse_indirect_refs_from_slice(&after[..close]);
    }

    // Single `N G R` reference.
    parse_indirect_refs_from_slice(&dict[i..])
        .into_iter()
        .take(1)
        .collect()
}

fn parse_indirect_refs_from_slice(slice: &[u8]) -> Vec<u32> {
    let text = String::from_utf8_lossy(slice);
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut refs = Vec::new();
    let mut idx = 0;
    while idx + 2 < tokens.len() {
        if tokens[idx + 2] == "R"
            && let (Ok(obj_num), Ok(_gen_num)) =
                (tokens[idx].parse::<u32>(), tokens[idx + 1].parse::<u32>())
        {
            refs.push(obj_num);
            idx += 3;
            continue;
        }
        // Stop at the next dictionary key if scanning past a single ref.
        if tokens[idx].starts_with('/') || tokens[idx].starts_with(">>") {
            break;
        }
        idx += 1;
    }
    refs
}

fn extract_info_title(objects: &[PdfObject]) -> Option<String> {
    for obj in objects {
        if let Some(idx) = find_subslice(&obj.body, b"/Title") {
            let mut i = idx + b"/Title".len();
            while i < obj.body.len() && is_pdf_whitespace(obj.body[i]) {
                i += 1;
            }
            if i < obj.body.len() && obj.body[i] == b'(' {
                let (decoded, _) = parse_pdf_literal_string(&obj.body, i);
                let trimmed = decoded.trim().to_string();
                if !trimmed.is_empty() {
                    return Some(trimmed);
                }
            } else if i < obj.body.len()
                && obj.body[i] == b'<'
                && obj.body.get(i + 1) != Some(&b'<')
            {
                let (decoded, _) = parse_pdf_hex_string(&obj.body, i);
                let trimmed = decoded.trim().to_string();
                if !trimmed.is_empty() {
                    return Some(trimmed);
                }
            }
        }
    }
    None
}

const UNSUPPORTED_STREAM_FILTERS: &[&[u8]] = &[
    b"/LZWDecode",
    b"/ASCII85Decode",
    b"/ASCIIHexDecode",
    b"/RunLengthDecode",
    b"/CCITTFaxDecode",
    b"/JBIG2Decode",
    b"/DCTDecode",
    b"/JPXDecode",
    b"/Crypt",
];

fn extract_pdf_stream<'a>(
    obj_body: &'a [u8],
    remaining_budget: &mut u64,
    strict_content_stream: bool,
) -> OfficeResult<Option<Cow<'a, [u8]>>> {
    let Some(stream_pos) = find_subslice(obj_body, b"stream") else {
        return Ok(None);
    };
    let header = &obj_body[..stream_pos];

    let mut start = stream_pos + b"stream".len();
    if obj_body.get(start) == Some(&b'\r') {
        start += 1;
    }
    if obj_body.get(start) == Some(&b'\n') {
        start += 1;
    }
    let Some(rest) = obj_body.get(start..) else {
        return Ok(None);
    };
    let Some(end_rel) = find_subslice(rest, b"endstream") else {
        return Ok(None);
    };
    let mut raw_stream = &rest[..end_rel];
    // Trim a single trailing EOL before `endstream` per PDF 1.7 §7.3.8.1.
    if let Some(stripped) = raw_stream.strip_suffix(b"\r\n") {
        raw_stream = stripped;
    } else if let Some(stripped) = raw_stream.strip_suffix(b"\n") {
        raw_stream = stripped;
    }

    for &filter in UNSUPPORTED_STREAM_FILTERS {
        if find_subslice(header, filter).is_some() {
            // In non-page fallback scan, skip image XObjects cleanly.
            if !strict_content_stream && find_subslice(header, b"/Subtype /Image").is_some() {
                return Ok(None);
            }
            return Err(OfficeError::InvalidFormat(format!(
                "PDF stream uses unsupported compression filter {}",
                String::from_utf8_lossy(filter)
            )));
        }
    }

    if find_subslice(header, b"/FlateDecode").is_some() {
        let inflated = inflate_flate_stream_bounded(raw_stream, remaining_budget)?;
        return Ok(Some(Cow::Owned(inflated)));
    }

    if find_subslice(header, b"/Filter").is_some() {
        return Err(OfficeError::InvalidFormat(
            "PDF stream uses an unrecognized /Filter compression method".to_string(),
        ));
    }

    Ok(Some(Cow::Borrowed(raw_stream)))
}

fn inflate_flate_stream_bounded(raw: &[u8], remaining_budget: &mut u64) -> OfficeResult<Vec<u8>> {
    let limit = *remaining_budget;
    let try_zlib = read_bounded_decoder(ZlibDecoder::new(raw), limit);
    let out = match try_zlib {
        Ok(bytes) => bytes,
        Err(err @ OfficeError::ArchiveTooLarge { .. }) => return Err(err),
        Err(zlib_err) => {
            // Some producers emit raw RFC 1951 deflate streams without zlib wrapper.
            match read_bounded_decoder(DeflateDecoder::new(raw), limit) {
                Ok(bytes) => bytes,
                Err(err @ OfficeError::ArchiveTooLarge { .. }) => return Err(err),
                Err(_) => return Err(zlib_err),
            }
        }
    };
    *remaining_budget = remaining_budget.saturating_sub(out.len() as u64);
    Ok(out)
}

fn read_bounded_decoder<R: Read>(decoder: R, max_bytes: u64) -> OfficeResult<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = decoder.take(max_bytes.saturating_add(1));
    limited.read_to_end(&mut out).map_err(|err| {
        OfficeError::InvalidFormat(format!(
            "failed to decompress /FlateDecode PDF stream: {err}"
        ))
    })?;
    if out.len() as u64 > max_bytes {
        return Err(OfficeError::ArchiveTooLarge {
            actual: out.len(),
            max: usize::try_from(MAX_UNCOMPRESSED_BYTES).unwrap_or(usize::MAX),
        });
    }
    Ok(out)
}

#[derive(Debug, Clone)]
enum StreamToken {
    Number(f32),
    Str(String),
    Array(Vec<ArrayItem>),
    Word(String),
}

#[derive(Debug, Clone)]
enum ArrayItem {
    Str(String),
    Number(f32),
}

fn parse_content_stream(stream: &[u8]) -> Vec<TextRun> {
    let tokens = tokenize_content_stream(stream);
    let mut runs = Vec::new();
    let mut operands: Vec<StreamToken> = Vec::new();

    let mut in_text = false;
    let mut cur_x: f32 = 72.0;
    let mut cur_y: f32 = 720.0;
    let mut font_size: f32 = 12.0;
    let mut leading: f32 = 14.0;

    for tok in tokens {
        match tok {
            StreamToken::Word(op) => {
                match op.as_str() {
                    "BT" => {
                        in_text = true;
                        cur_x = 72.0;
                        cur_y = 720.0;
                    }
                    "ET" => {
                        in_text = false;
                    }
                    "Tf" => {
                        if let Some(StreamToken::Number(sz)) = operands.last()
                            && sz.is_finite()
                            && *sz > 0.0
                        {
                            font_size = *sz;
                        }
                    }
                    "TL" => {
                        if let Some(StreamToken::Number(tl)) = operands.last()
                            && tl.is_finite()
                        {
                            leading = *tl;
                        }
                    }
                    "Td" | "TD" => {
                        if operands.len() >= 2
                            && let (StreamToken::Number(tx), StreamToken::Number(ty)) =
                                (&operands[operands.len() - 2], &operands[operands.len() - 1])
                        {
                            cur_x += *tx;
                            cur_y += *ty;
                            if op == "TD" {
                                leading = -*ty;
                            }
                        }
                    }
                    "Tm" => {
                        if operands.len() >= 6
                            && let (StreamToken::Number(e), StreamToken::Number(f)) =
                                (&operands[operands.len() - 2], &operands[operands.len() - 1])
                        {
                            cur_x = *e;
                            cur_y = *f;
                        }
                    }
                    "T*" => {
                        cur_y -= leading;
                    }
                    "Tj" if in_text => {
                        if let Some(StreamToken::Str(text)) = operands.last()
                            && !text.trim().is_empty()
                        {
                            runs.push(TextRun {
                                text: text.clone(),
                                x: cur_x,
                                y: cur_y,
                                font_size,
                            });
                        }
                    }
                    "'" | "\"" if in_text => {
                        cur_y -= leading;
                        if let Some(StreamToken::Str(text)) = operands.last()
                            && !text.trim().is_empty()
                        {
                            runs.push(TextRun {
                                text: text.clone(),
                                x: cur_x,
                                y: cur_y,
                                font_size,
                            });
                        }
                    }
                    "TJ" if in_text => {
                        if let Some(StreamToken::Array(items)) = operands.last() {
                            let mut combined = String::new();
                            for item in items {
                                match item {
                                    ArrayItem::Str(s) => combined.push_str(s),
                                    ArrayItem::Number(adj) => {
                                        // Negative adjustment in TJ shifts text right (word space).
                                        if *adj < -120.0 && !combined.ends_with(' ') {
                                            combined.push(' ');
                                        }
                                    }
                                }
                            }
                            if !combined.trim().is_empty() {
                                runs.push(TextRun {
                                    text: combined,
                                    x: cur_x,
                                    y: cur_y,
                                    font_size,
                                });
                            }
                        }
                    }
                    _ => {}
                }
                operands.clear();
            }
            other => operands.push(other),
        }
    }

    runs
}

fn tokenize_content_stream(stream: &[u8]) -> Vec<StreamToken> {
    let mut tokens = Vec::new();
    let len = stream.len();
    let mut i = 0;

    while i < len && tokens.len() < MAX_PDF_TOKENS {
        let b = stream[i];
        if is_pdf_whitespace(b) {
            i += 1;
            continue;
        }
        // PDF comment until end of line
        if b == b'%' {
            while i < len && stream[i] != b'\n' && stream[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        // Literal string (...)
        if b == b'(' {
            let (s, next_i) = parse_pdf_literal_string(stream, i);
            tokens.push(StreamToken::Str(s));
            i = next_i;
            continue;
        }
        // Hex string <...> (not dictionary <<)
        if b == b'<' && stream.get(i + 1) != Some(&b'<') {
            let (s, next_i) = parse_pdf_hex_string(stream, i);
            tokens.push(StreamToken::Str(s));
            i = next_i;
            continue;
        }
        // Array [...] (used for TJ)
        if b == b'[' {
            let (arr, next_i) = parse_pdf_array(stream, i);
            tokens.push(StreamToken::Array(arr));
            i = next_i;
            continue;
        }
        // Name token /FontName -> treat as operand word (not operator)
        if b == b'/' {
            let start = i;
            i += 1;
            while i < len && !is_pdf_delimiter_or_ws(stream[i]) {
                i += 1;
            }
            let name = String::from_utf8_lossy(&stream[start..i]).into_owned();
            tokens.push(StreamToken::Str(name));
            continue;
        }
        // Dictionary delimiters << or >>
        if (b == b'<' && stream.get(i + 1) == Some(&b'<'))
            || (b == b'>' && stream.get(i + 1) == Some(&b'>'))
        {
            i += 2;
            continue;
        }
        // Single-char operators ' and "
        if b == b'\'' || b == b'"' {
            tokens.push(StreamToken::Word((b as char).to_string()));
            i += 1;
            continue;
        }
        // Number or operator word
        let start = i;
        while i < len && !is_pdf_delimiter_or_ws(stream[i]) {
            i += 1;
        }
        if i == start {
            i += 1;
            continue;
        }
        let raw = String::from_utf8_lossy(&stream[start..i]);
        if let Ok(num) = raw.parse::<f32>()
            && num.is_finite()
        {
            tokens.push(StreamToken::Number(num));
        } else {
            tokens.push(StreamToken::Word(raw.into_owned()));
        }
    }

    tokens
}

fn parse_pdf_array(stream: &[u8], start: usize) -> (Vec<ArrayItem>, usize) {
    let mut items = Vec::new();
    let len = stream.len();
    let mut i = start + 1;

    while i < len {
        let b = stream[i];
        if b == b']' {
            return (items, i + 1);
        }
        if is_pdf_whitespace(b) {
            i += 1;
            continue;
        }
        if b == b'(' {
            let (s, next_i) = parse_pdf_literal_string(stream, i);
            items.push(ArrayItem::Str(s));
            i = next_i;
            continue;
        }
        if b == b'<' && stream.get(i + 1) != Some(&b'<') {
            let (s, next_i) = parse_pdf_hex_string(stream, i);
            items.push(ArrayItem::Str(s));
            i = next_i;
            continue;
        }
        let tok_start = i;
        while i < len && !is_pdf_delimiter_or_ws(stream[i]) {
            i += 1;
        }
        if i == tok_start {
            i += 1;
            continue;
        }
        let raw = String::from_utf8_lossy(&stream[tok_start..i]);
        if let Ok(num) = raw.parse::<f32>()
            && num.is_finite()
        {
            items.push(ArrayItem::Number(num));
        }
    }

    (items, i)
}

fn parse_pdf_literal_string(bytes: &[u8], start: usize) -> (String, usize) {
    let mut out = Vec::new();
    let len = bytes.len();
    let mut i = start + 1;
    let mut depth: usize = 1;

    while i < len && depth > 0 {
        let b = bytes[i];
        if b == b'\\' && i + 1 < len {
            i += 1;
            match bytes[i] {
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'b' => out.push(0x08),
                b'f' => out.push(0x0C),
                b'(' => out.push(b'('),
                b')' => out.push(b')'),
                b'\\' => out.push(b'\\'),
                b'\n' => {}
                b'\r' => {
                    if bytes.get(i + 1) == Some(&b'\n') {
                        i += 1;
                    }
                }
                c if (b'0'..=b'7').contains(&c) => {
                    let mut val: u32 = u32::from(c - b'0');
                    for _ in 0..2 {
                        if let Some(&next) = bytes.get(i + 1)
                            && (b'0'..=b'7').contains(&next)
                        {
                            i += 1;
                            val = val * 8 + u32::from(next - b'0');
                        } else {
                            break;
                        }
                    }
                    out.push((val & 0xFF) as u8);
                }
                other => out.push(other),
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            depth += 1;
            out.push(b);
        } else if b == b')' {
            depth -= 1;
            if depth > 0 {
                out.push(b);
            }
        } else {
            out.push(b);
        }
        i += 1;
    }

    (String::from_utf8_lossy(&out).into_owned(), i)
}

fn parse_pdf_hex_string(bytes: &[u8], start: usize) -> (String, usize) {
    let mut hex_digits = Vec::new();
    let len = bytes.len();
    let mut i = start + 1;
    while i < len {
        let b = bytes[i];
        i += 1;
        if b == b'>' {
            break;
        }
        if b.is_ascii_hexdigit() {
            hex_digits.push(b);
        }
    }
    if hex_digits.len() % 2 == 1 {
        hex_digits.push(b'0');
    }
    let mut decoded_bytes = Vec::with_capacity(hex_digits.len() / 2);
    for &[hi_b, lo_b] in hex_digits.as_chunks::<2>().0 {
        if let (Some(hi), Some(lo)) = (hex_nibble(hi_b), hex_nibble(lo_b)) {
            decoded_bytes.push((hi << 4) | lo);
        }
    }

    // Handle UTF-16BE BOM (FE FF)
    if decoded_bytes.starts_with(&[0xFE, 0xFF]) && decoded_bytes.len() >= 4 {
        let units: Vec<u16> = decoded_bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        return (String::from_utf16_lossy(&units), i);
    }

    (String::from_utf8_lossy(&decoded_bytes).into_owned(), i)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_pdf_whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
}

fn is_pdf_delimiter_or_ws(b: u8) -> bool {
    is_pdf_whitespace(b)
        || matches!(
            b,
            b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Builds a valid, spec-compliant multi-page PDF 1.4 document in memory.
    pub(crate) fn build_sample_pdf(title: &str, pages_streams: &[&str]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"%PDF-1.4\n");

        // Object layout:
        // 1: Catalog
        // 2: Pages
        // 3: Font (Helvetica)
        // 4: Info
        // 5 + 2*i: Page i
        // 6 + 2*i: Contents stream i
        let mut offsets: Vec<usize> = Vec::new();
        let page_count = pages_streams.len();
        let kids: Vec<String> = (0..page_count)
            .map(|i| format!("{} 0 R", 5 + i * 2))
            .collect();

        // Obj 1: Catalog
        offsets.push(buf.len());
        buf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

        // Obj 2: Pages
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
                kids.join(" "),
                page_count
            )
            .as_bytes(),
        );

        // Obj 3: Font
        offsets.push(buf.len());
        buf.extend_from_slice(
            b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        );

        // Obj 4: Info
        offsets.push(buf.len());
        buf.extend_from_slice(format!("4 0 obj\n<< /Title ({title}) >>\nendobj\n").as_bytes());

        // Page + Content objects
        for (i, stream) in pages_streams.iter().enumerate() {
            let page_obj = 5 + i * 2;
            let content_obj = 6 + i * 2;

            offsets.push(buf.len());
            buf.extend_from_slice(
                format!(
                    "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_obj} 0 R >>\nendobj\n"
                )
                .as_bytes(),
            );

            offsets.push(buf.len());
            buf.extend_from_slice(
                format!(
                    "{content_obj} 0 obj\n<< /Length {} >>\nstream\n{stream}\nendstream\nendobj\n",
                    stream.len()
                )
                .as_bytes(),
            );
        }

        let xref_offset = buf.len();
        buf.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
        buf.extend_from_slice(b"0000000000 65535 f \n");
        for off in &offsets {
            buf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        buf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R /Info 4 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                offsets.len() + 1
            )
            .as_bytes(),
        );
        buf
    }

    #[test]
    fn pdf_parses_multipage_tj_and_tj_array_with_normalized_bbox() -> OfficeResult<()> {
        let p1 = "BT\n/F1 18 Tf\n1 0 0 1 72 720 Tm\n(Executive Brief \\(2026\\)) Tj\n/F1 12 Tf\n0 -24 Td\n[(Pure) -180 (Rust) -180 (Refinery)] TJ\nET";
        let p2 = "BT\n/F1 16 Tf\n72 700 Td\n(Appendix) Tj\n/F1 11 Tf\n0 -20 Td\n(Verified offline.) Tj\nET";
        let pdf_bytes = build_sample_pdf("FDBase Technical Brief", &[p1, p2]);

        let ir = parse_pdf(&pdf_bytes)?;
        assert_eq!(ir.format, DocFormat::Pdf);
        assert_eq!(ir.title, "FDBase Technical Brief");
        assert_eq!(ir.page_count, 2);
        assert_eq!(ir.headings, vec!["Executive Brief (2026)", "Appendix"]);
        assert_eq!(ir.chunks.len(), 4);

        assert_eq!(ir.chunks[0].page_no, 1);
        assert_eq!(ir.chunks[0].text, "Executive Brief (2026)");
        assert_eq!(ir.chunks[1].page_no, 1);
        assert_eq!(ir.chunks[1].text, "Pure Rust Refinery");
        assert_eq!(ir.chunks[1].heading_path, vec!["Executive Brief (2026)"]);
        assert_eq!(ir.chunks[0].locator, "page:1#block:0");
        assert_eq!(ir.chunks[1].locator, "page:1#block:1");
        assert_eq!(ir.chunks[2].page_no, 2);
        assert_eq!(ir.chunks[2].locator, "page:2#block:0");
        assert_eq!(ir.chunks[2].text, "Appendix");
        assert_eq!(ir.chunks[3].page_no, 2);
        assert_eq!(ir.chunks[3].locator, "page:2#block:1");
        assert_eq!(ir.chunks[3].text, "Verified offline.");
        assert!(ir.markdown_summary.contains("# FDBase Technical Brief"));
        assert!(ir.markdown_summary.contains("## Page 1"));
        assert!(ir.markdown_summary.contains("## Page 2"));
        assert!(ir.markdown_summary.contains("Pure Rust Refinery"));

        for chunk in &ir.chunks {
            assert!(chunk.bbox[0] >= 0.0 && chunk.bbox[0] < chunk.bbox[2] && chunk.bbox[2] <= 1.0);
            assert!(chunk.bbox[1] >= 0.0 && chunk.bbox[1] < chunk.bbox[3] && chunk.bbox[3] <= 1.0);
        }
        assert_eq!(ir.sha256, sha256_hex(&pdf_bytes));
        Ok(())
    }

    #[test]
    fn pdf_rejects_spoofed_non_pdf_bytes_cleanly() {
        for spoof in [
            b"<html><body>not a pdf</body></html>".as_slice(),
            b"PK\x03\x04not-a-pdf".as_slice(),
            b"%PDF-XYZ bogus version".as_slice(),
            b"%PDF-".as_slice(),
            b"".as_slice(),
        ] {
            let res = parse_pdf(spoof);
            assert!(
                matches!(res, Err(OfficeError::InvalidMagic(_))),
                "expected spoofed payload {:?} to fail with InvalidMagic",
                String::from_utf8_lossy(spoof)
            );
        }

        // Valid magic header but no PDF objects at all.
        let res = parse_pdf(b"%PDF-1.7\njust plain text disguised as pdf");
        assert!(matches!(res, Err(OfficeError::InvalidFormat(_))));
    }

    /// Builds a valid PDF 1.4 document whose content streams are compressed with `/FlateDecode`.
    pub(crate) fn build_flate_pdf(
        title: &str,
        pages_streams: &[&str],
    ) -> Result<Vec<u8>, std::io::Error> {
        use std::io::Write;

        use flate2::Compression;
        use flate2::write::ZlibEncoder;

        let mut encoded_streams: Vec<Vec<u8>> = Vec::with_capacity(pages_streams.len());
        for stream in pages_streams {
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
            enc.write_all(stream.as_bytes())?;
            encoded_streams.push(enc.finish()?);
        }
        Ok(build_filtered_pdf(title, "/FlateDecode", &encoded_streams))
    }

    fn build_filtered_pdf(title: &str, filter: &str, raw_streams: &[Vec<u8>]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"%PDF-1.4\n");

        let mut offsets: Vec<usize> = Vec::new();
        let page_count = raw_streams.len();
        let kids: Vec<String> = (0..page_count)
            .map(|i| format!("{} 0 R", 5 + i * 2))
            .collect();

        offsets.push(buf.len());
        buf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
                kids.join(" "),
                page_count
            )
            .as_bytes(),
        );
        offsets.push(buf.len());
        buf.extend_from_slice(
            b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        );
        offsets.push(buf.len());
        buf.extend_from_slice(format!("4 0 obj\n<< /Title ({title}) >>\nendobj\n").as_bytes());

        for (i, stream_bytes) in raw_streams.iter().enumerate() {
            let page_obj = 5 + i * 2;
            let content_obj = 6 + i * 2;
            offsets.push(buf.len());
            buf.extend_from_slice(
                format!(
                    "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_obj} 0 R >>\nendobj\n"
                )
                .as_bytes(),
            );
            offsets.push(buf.len());
            buf.extend_from_slice(
                format!(
                    "{content_obj} 0 obj\n<< /Filter {filter} /Length {} >>\nstream\n",
                    stream_bytes.len()
                )
                .as_bytes(),
            );
            buf.extend_from_slice(stream_bytes);
            buf.extend_from_slice(b"\nendstream\nendobj\n");
        }

        let xref_offset = buf.len();
        buf.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
        buf.extend_from_slice(b"0000000000 65535 f \n");
        for off in &offsets {
            buf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        buf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R /Info 4 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                offsets.len() + 1
            )
            .as_bytes(),
        );
        buf
    }

    #[test]
    fn pdf_decompresses_flate_decode_streams_and_extracts_text()
    -> Result<(), Box<dyn std::error::Error>> {
        let p1 = "BT /F1 18 Tf 72 720 Td (Compressed Report) Tj /F1 12 Tf 0 -24 Td (Revenue grew 42% YoY.) Tj ET";
        let pdf_bytes = build_flate_pdf("Compressed Report", &[p1])?;
        let ir = parse_pdf(&pdf_bytes)?;
        assert_eq!(ir.format, DocFormat::Pdf);
        assert_eq!(ir.title, "Compressed Report");
        assert_eq!(ir.headings, vec!["Compressed Report"]);
        assert_eq!(ir.chunks.len(), 2);
        assert_eq!(ir.chunks[0].text, "Compressed Report");
        assert_eq!(ir.chunks[1].text, "Revenue grew 42% YoY.");
        Ok(())
    }

    #[test]
    fn pdf_rejects_corrupt_flate_decode_and_unsupported_filters_explicitly() {
        let corrupt_flate =
            build_filtered_pdf("Corrupt", "/FlateDecode", &[b"not-valid-zlib".to_vec()]);
        let err = parse_pdf(&corrupt_flate);
        assert!(
            matches!(err, Err(OfficeError::InvalidFormat(_))),
            "expected corrupt FlateDecode stream to return InvalidFormat, got {err:?}"
        );

        let lzw_pdf = build_filtered_pdf("Legacy LZW", "/LZWDecode", &[vec![0x80, 0x0b, 0x60]]);
        let lzw_err = parse_pdf(&lzw_pdf);
        assert!(
            matches!(lzw_err, Err(OfficeError::InvalidFormat(_))),
            "expected unsupported LZWDecode filter to return InvalidFormat, got {lzw_err:?}"
        );
    }

    #[test]
    fn pdf_rejects_flate_decode_decompression_bomb() -> Result<(), Box<dyn std::error::Error>> {
        use std::io::Write;

        use flate2::Compression;
        use flate2::write::ZlibEncoder;

        let mut enc = ZlibEncoder::new(Vec::new(), Compression::best());
        let chunk = vec![b' '; 1024 * 1024];
        for _ in 0..66 {
            enc.write_all(&chunk)?;
        }
        let bomb_stream = enc.finish()?;
        let bomb_pdf = build_filtered_pdf("Bomb", "/FlateDecode", &[bomb_stream]);

        let err = parse_pdf(&bomb_pdf);
        assert!(
            matches!(err, Err(OfficeError::ArchiveTooLarge { .. })),
            "expected FlateDecode bomb to be rejected with ArchiveTooLarge, got {err:?}"
        );
        Ok(())
    }

    #[test]
    fn pdf_decodes_hex_strings_and_utf16be() -> OfficeResult<()> {
        // <48656C6C6F> = "Hello", <FEFF00410042> = "AB"
        let stream = "BT /F1 12 Tf 72 700 Td <48656C6C6F> Tj 0 -18 Td [<FEFF00410042>] TJ ET";
        let pdf_bytes = build_sample_pdf("Hex Test", &[stream]);
        let ir = parse_pdf(&pdf_bytes)?;
        assert_eq!(ir.chunks.len(), 2);
        assert_eq!(ir.chunks[0].text, "Hello");
        assert_eq!(ir.chunks[1].text, "AB");
        Ok(())
    }
}
