//! Pure-Rust OOXML `.pptx` parser built on `zip` + `quick-xml`.

use quick_xml::Reader;
use quick_xml::events::Event;

use crate::docir::{
    DocFormat, DocIr, DocIrChunk, DocIrTable, OfficeError, OfficeResult, SafeZipArchive,
    extract_ooxml_core_title, normalized_flow_bbox, sha256_hex, validate_xml_safety,
};

const DEFAULT_SLIDE_CX: f32 = 9_144_000.0;
const DEFAULT_SLIDE_CY: f32 = 6_858_000.0;

#[derive(Debug, Clone)]
struct SlideShape {
    is_title: bool,
    bbox: Option<[f32; 4]>,
    paragraphs: Vec<String>,
}

#[derive(Debug, Default)]
struct ParsedSlide {
    shapes: Vec<SlideShape>,
    tables: Vec<Vec<Vec<String>>>,
}

/// Parses a `.pptx` archive into a normalized [`DocIr`].
pub fn parse_pptx(bytes: &[u8]) -> OfficeResult<DocIr> {
    let sha256 = sha256_hex(bytes);
    let archive = SafeZipArchive::from_bytes(bytes)?;

    let mut slide_entries: Vec<(u32, String)> = archive
        .iter()
        .filter_map(|(name, _)| {
            let rest = name.strip_prefix("ppt/slides/slide")?;
            let num_str = rest.strip_suffix(".xml")?;
            let num = num_str.parse::<u32>().ok()?;
            Some((num, name.to_string()))
        })
        .collect();
    slide_entries.sort_by_key(|(num, _)| *num);

    if slide_entries.is_empty() && archive.get("ppt/presentation.xml").is_none() {
        return Err(OfficeError::InvalidFormat(
            "PPTX archive missing 'ppt/presentation.xml' and 'ppt/slides/slide*.xml'".to_string(),
        ));
    }

    let core_title = extract_ooxml_core_title(&archive)?;
    let (slide_cx, slide_cy) = match archive.get_utf8("ppt/presentation.xml")? {
        Some(xml) => {
            validate_xml_safety(&xml, "ppt/presentation.xml")?;
            parse_slide_size(&xml).unwrap_or((DEFAULT_SLIDE_CX, DEFAULT_SLIDE_CY))
        }
        None => (DEFAULT_SLIDE_CX, DEFAULT_SLIDE_CY),
    };

    let mut headings = Vec::new();
    let mut tables = Vec::new();
    let mut chunks = Vec::new();
    let mut first_slide_title: Option<String> = None;

    for (order_idx, (slide_num, path)) in slide_entries.iter().enumerate() {
        let page_no = if *slide_num > 0 {
            *slide_num
        } else {
            u32::try_from(order_idx + 1).unwrap_or(1)
        };
        let Some(slide_xml) = archive.get_utf8(path)? else {
            continue;
        };
        validate_xml_safety(&slide_xml, path)?;
        let parsed = parse_slide_xml(&slide_xml, slide_cx, slide_cy)?;

        let slide_title = parsed
            .shapes
            .iter()
            .find(|s| s.is_title && !s.paragraphs.is_empty())
            .and_then(|s| s.paragraphs.first().cloned())
            .or_else(|| {
                parsed
                    .shapes
                    .iter()
                    .find_map(|s| s.paragraphs.first().cloned())
            });

        let heading_path = if let Some(ref title) = slide_title {
            headings.push(title.clone());
            if first_slide_title.is_none() {
                first_slide_title = Some(title.clone());
            }
            vec![title.clone()]
        } else {
            Vec::new()
        };

        let non_empty_shapes: Vec<&SlideShape> = parsed
            .shapes
            .iter()
            .filter(|s| !s.paragraphs.is_empty())
            .collect();
        let total_slots = non_empty_shapes.len() + parsed.tables.len();

        for (slot_idx, shape) in non_empty_shapes.iter().enumerate() {
            let text = shape.paragraphs.join("\n");
            if text.trim().is_empty() {
                continue;
            }
            let bbox = shape
                .bbox
                .unwrap_or_else(|| normalized_flow_bbox(slot_idx, total_slots.max(1)));
            let chunk_index = chunks.len();
            chunks.push(DocIrChunk {
                chunk_index,
                page_no,
                block_index: 0,
                locator: String::new(),
                heading_path: heading_path.clone(),
                bbox,
                text,
            });
        }

        for (t_offset, raw_rows) in parsed.tables.into_iter().enumerate() {
            if raw_rows.is_empty() {
                continue;
            }
            let mut row_iter = raw_rows.into_iter();
            let headers = row_iter.next().unwrap_or_default();
            let data_rows: Vec<Vec<String>> = row_iter.collect();

            let mut summary_lines = Vec::new();
            if !headers.is_empty() {
                summary_lines.push(headers.join(" | "));
            }
            for row in &data_rows {
                summary_lines.push(row.join(" | "));
            }
            let table_text = summary_lines.join("\n");

            let table_index = tables.len();
            tables.push(DocIrTable {
                table_index,
                page_no,
                locator: String::new(),
                name: slide_title.clone(),
                headers,
                rows: data_rows,
            });

            if !table_text.trim().is_empty() {
                let chunk_index = chunks.len();
                chunks.push(DocIrChunk {
                    chunk_index,
                    page_no,
                    block_index: 0,
                    locator: String::new(),
                    heading_path: heading_path.clone(),
                    bbox: normalized_flow_bbox(
                        non_empty_shapes.len() + t_offset,
                        total_slots.max(1),
                    ),
                    text: table_text,
                });
            }
        }
    }

    let page_count = u32::try_from(slide_entries.len().max(1)).unwrap_or(1);
    let title = core_title.or(first_slide_title).unwrap_or_default();

    Ok(DocIr {
        format: DocFormat::Pptx,
        title,
        page_count,
        headings,
        tables,
        chunks,
        markdown_summary: String::new(),
        sha256,
    }
    .finalize())
}

fn parse_slide_size(xml: &str) -> Option<(f32, f32)> {
    let mut reader = Reader::from_str(xml);
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e) | Event::Empty(ref e))
                if e.local_name().as_ref() == b"sldSz" =>
            {
                let mut cx = None;
                let mut cy = None;
                for attr in e.attributes().flatten() {
                    if let Ok(val) = attr.unescape_value() {
                        match attr.key.local_name().as_ref() {
                            b"cx" => cx = val.parse::<f32>().ok(),
                            b"cy" => cy = val.parse::<f32>().ok(),
                            _ => {}
                        }
                    }
                }
                if let (Some(w), Some(h)) = (cx, cy)
                    && w > 0.0
                    && h > 0.0
                {
                    return Some((w, h));
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    None
}

fn parse_slide_xml(xml: &str, slide_cx: f32, slide_cy: f32) -> OfficeResult<ParsedSlide> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut result = ParsedSlide::default();

    // Shape tracking
    let mut in_sp = false;
    let mut in_tx_body = false;
    let mut in_xfrm = false;
    let mut shape_is_title = false;
    let mut shape_off: Option<(f32, f32)> = None;
    let mut shape_ext: Option<(f32, f32)> = None;
    let mut shape_paragraphs: Vec<String> = Vec::new();

    // Table tracking
    let mut in_tbl = false;
    let mut current_table_rows: Vec<Vec<String>> = Vec::new();
    let mut in_tr = false;
    let mut current_row: Vec<String> = Vec::new();
    let mut in_tc = false;
    let mut current_cell_paras: Vec<String> = Vec::new();

    // Paragraph & text run tracking
    let mut in_p = false;
    let mut in_t = false;
    let mut para_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"sp" => {
                    in_sp = true;
                    shape_is_title = false;
                    shape_off = None;
                    shape_ext = None;
                    shape_paragraphs.clear();
                }
                b"ph" if in_sp => {
                    if is_title_placeholder(e)? {
                        shape_is_title = true;
                    }
                }
                b"xfrm" if in_sp => {
                    in_xfrm = true;
                }
                b"off" if in_sp && in_xfrm => {
                    shape_off = extract_pair_f32(e, b"x", b"y");
                }
                b"ext" if in_sp && in_xfrm => {
                    shape_ext = extract_pair_f32(e, b"cx", b"cy");
                }
                b"txBody" if in_sp => {
                    in_tx_body = true;
                }
                b"tbl" => {
                    in_tbl = true;
                    current_table_rows.clear();
                }
                b"tr" if in_tbl => {
                    in_tr = true;
                    current_row.clear();
                }
                b"tc" if in_tbl && in_tr => {
                    in_tc = true;
                    current_cell_paras.clear();
                }
                b"p" if in_tx_body || in_tc => {
                    in_p = true;
                    para_buf.clear();
                }
                b"t" if in_p => {
                    in_t = true;
                }
                b"br" if in_p => {
                    para_buf.push('\n');
                }
                _ => {}
            },
            Ok(Event::Empty(ref e)) => match e.local_name().as_ref() {
                b"ph" if in_sp => {
                    if is_title_placeholder(e)? {
                        shape_is_title = true;
                    }
                }
                b"off" if in_sp && in_xfrm => {
                    shape_off = extract_pair_f32(e, b"x", b"y");
                }
                b"ext" if in_sp && in_xfrm => {
                    shape_ext = extract_pair_f32(e, b"cx", b"cy");
                }
                b"br" if in_p => {
                    para_buf.push('\n');
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_t => {
                let decoded = e
                    .unescape()
                    .map_err(|err| OfficeError::Xml(format!("pptx text unescape: {err}")))?;
                para_buf.push_str(&decoded);
            }
            Ok(Event::CData(e)) if in_t => {
                let text = std::str::from_utf8(e.as_ref())
                    .map_err(|err| OfficeError::Utf8(format!("pptx cdata: {err}")))?;
                para_buf.push_str(text);
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => in_t = false,
                b"p" if in_p => {
                    in_p = false;
                    let trimmed = std::mem::take(&mut para_buf).trim().to_string();
                    if !trimmed.is_empty() {
                        if in_tc {
                            current_cell_paras.push(trimmed);
                        } else if in_tx_body {
                            shape_paragraphs.push(trimmed);
                        }
                    }
                }
                b"txBody" => in_tx_body = false,
                b"xfrm" => in_xfrm = false,
                b"sp" if in_sp => {
                    in_sp = false;
                    let bbox = match (shape_off, shape_ext) {
                        (Some((x, y)), Some((cx, cy))) if slide_cx > 0.0 && slide_cy > 0.0 => {
                            let x0 = (x / slide_cx).clamp(0.0, 1.0);
                            let y0 = (y / slide_cy).clamp(0.0, 1.0);
                            let x1 = ((x + cx) / slide_cx).clamp(x0, 1.0);
                            let y1 = ((y + cy) / slide_cy).clamp(y0, 1.0);
                            Some([x0, y0, x1, y1])
                        }
                        _ => None,
                    };
                    result.shapes.push(SlideShape {
                        is_title: shape_is_title,
                        bbox,
                        paragraphs: std::mem::take(&mut shape_paragraphs),
                    });
                }
                b"tc" if in_tc => {
                    in_tc = false;
                    current_row.push(current_cell_paras.join("\n"));
                }
                b"tr" if in_tr => {
                    in_tr = false;
                    let row = std::mem::take(&mut current_row);
                    if !row.is_empty() {
                        current_table_rows.push(row);
                    }
                }
                b"tbl" if in_tbl => {
                    in_tbl = false;
                    let rows = std::mem::take(&mut current_table_rows);
                    if !rows.is_empty() {
                        result.tables.push(rows);
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse pptx slide xml: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok(result)
}

fn is_title_placeholder(e: &quick_xml::events::BytesStart<'_>) -> OfficeResult<bool> {
    for attr_res in e.attributes() {
        let attr =
            attr_res.map_err(|err| OfficeError::Xml(format!("pptx placeholder attr: {err}")))?;
        if attr.key.local_name().as_ref() == b"type" {
            let val = attr
                .unescape_value()
                .map_err(|err| OfficeError::Xml(format!("pptx attr unescape: {err}")))?;
            return Ok(matches!(val.as_ref(), "title" | "ctrTitle"));
        }
    }
    Ok(false)
}

fn extract_pair_f32(
    e: &quick_xml::events::BytesStart<'_>,
    k1: &[u8],
    k2: &[u8],
) -> Option<(f32, f32)> {
    let mut v1 = None;
    let mut v2 = None;
    for attr in e.attributes().flatten() {
        if let Ok(val) = attr.unescape_value() {
            let local = attr.key.local_name();
            if local.as_ref() == k1 {
                v1 = val.parse::<f32>().ok();
            } else if local.as_ref() == k2 {
                v2 = val.parse::<f32>().ok();
            }
        }
    }
    match (v1, v2) {
        (Some(a), Some(b)) => Some((a, b)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    use super::*;

    fn build_sample_pptx() -> OfficeResult<Vec<u8>> {
        let presentation_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>"#;

        let slide1_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="342900"/><a:ext cx="8229600" cy="1028700"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Q3 Architecture Review</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>Pure-Rust Wire v2 sidecar engine</a:t></a:r></a:p>
          <a:p><a:r><a:t>Zero outbound network egress</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>"#;

        let slide2_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>Performance Benchmarks</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:graphicFrame>
        <a:graphic><a:graphicData><a:tbl>
          <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Format</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>Latency</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
          <a:tr><a:tc><a:txBody><a:p><a:r><a:t>DOCX</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>2ms</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        </a:tbl></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>"#;

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (path, body) in [
                ("ppt/presentation.xml", presentation_xml.as_bytes()),
                ("ppt/slides/slide1.xml", slide1_xml.as_bytes()),
                ("ppt/slides/slide2.xml", slide2_xml.as_bytes()),
            ] {
                writer
                    .start_file(path, options)
                    .map_err(|err| OfficeError::Zip(err.to_string()))?;
                writer.write_all(body)?;
            }
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }
        Ok(cursor.into_inner())
    }

    #[test]
    fn pptx_parses_slides_titles_bbox_and_tables() -> OfficeResult<()> {
        let bytes = build_sample_pptx()?;
        let ir = parse_pptx(&bytes)?;

        assert_eq!(ir.format, DocFormat::Pptx);
        assert_eq!(ir.title, "Q3 Architecture Review");
        assert_eq!(ir.page_count, 2);
        assert_eq!(
            ir.headings,
            vec!["Q3 Architecture Review", "Performance Benchmarks"]
        );
        assert_eq!(ir.tables.len(), 1);
        assert_eq!(ir.tables[0].page_no, 2);
        assert_eq!(ir.tables[0].headers, vec!["Format", "Latency"]);
        assert_eq!(ir.tables[0].rows, vec![vec!["DOCX", "2ms"]]);

        // Verify xfrm-derived normalized bbox on slide 1 title shape:
        // x=457200/9144000=0.05, y=342900/6858000=0.05, x1=0.95, y1=0.20
        let title_chunk = &ir.chunks[0];
        assert_eq!(title_chunk.page_no, 1);
        assert_eq!(title_chunk.block_index, 0);
        assert_eq!(title_chunk.locator, "slide:1#block:0");
        assert_eq!(ir.chunks[1].locator, "slide:1#block:1");
        assert_eq!(ir.tables[0].locator, "slide:2#table:0");
        assert!((title_chunk.bbox[0] - 0.05).abs() < 0.01);
        assert!((title_chunk.bbox[1] - 0.05).abs() < 0.01);
        assert!((title_chunk.bbox[2] - 0.95).abs() < 0.01);
        assert!((title_chunk.bbox[3] - 0.20).abs() < 0.01);
        assert!(ir.markdown_summary.contains("# Q3 Architecture Review"));
        assert!(ir.markdown_summary.contains("## Slide 1"));
        assert!(ir.markdown_summary.contains("## Slide 2"));
        assert!(ir.markdown_summary.contains("| Format | Latency |"));
        assert_eq!(ir.sha256, sha256_hex(&bytes));
        Ok(())
    }

    #[test]
    fn pptx_orders_slides_numerically_not_lexicographically() -> OfficeResult<()> {
        let mk_slide = |title: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody>
  </p:sp></p:spTree></p:cSld>
</p:sld>"#
            )
        };

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (path, title) in [
                ("ppt/slides/slide10.xml", "Slide Ten"),
                ("ppt/slides/slide2.xml", "Slide Two"),
                ("ppt/slides/slide1.xml", "Slide One"),
            ] {
                writer
                    .start_file(path, options)
                    .map_err(|err| OfficeError::Zip(err.to_string()))?;
                writer.write_all(mk_slide(title).as_bytes())?;
            }
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }

        let ir = parse_pptx(&cursor.into_inner())?;
        assert_eq!(ir.headings, vec!["Slide One", "Slide Two", "Slide Ten"]);
        assert_eq!(ir.chunks[0].page_no, 1);
        assert_eq!(ir.chunks[1].page_no, 2);
        assert_eq!(ir.chunks[2].page_no, 10);
        Ok(())
    }
}
