//! Pure-Rust OOXML `.docx` parser and generator built on `zip` + `quick-xml`.

use std::io::{Cursor, Write};

use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use quick_xml::{Reader, Writer};
use zip::CompressionMethod;
use zip::write::SimpleFileOptions;

use crate::docir::{
    DocFormat, DocIr, DocIrChunk, DocIrTable, OfficeError, OfficeResult, SafeZipArchive,
    extract_ooxml_core_title, normalized_flow_bbox, sanitize_xml_text, sha256_hex,
    validate_xml_safety,
};

const W_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

#[derive(Debug, Clone)]
enum BodyItem {
    Paragraph {
        page_no: u32,
        heading_level: Option<usize>,
        text: String,
    },
    Table {
        page_no: u32,
        rows: Vec<Vec<String>>,
    },
}

/// Parses a `.docx` archive into a normalized [`DocIr`].
pub fn parse_docx(bytes: &[u8]) -> OfficeResult<DocIr> {
    let sha256 = sha256_hex(bytes);
    let archive = SafeZipArchive::from_bytes(bytes)?;

    let document_xml = archive.get_utf8("word/document.xml")?.ok_or_else(|| {
        OfficeError::InvalidFormat("DOCX archive missing required 'word/document.xml'".to_string())
    })?;
    validate_xml_safety(&document_xml, "word/document.xml")?;
    let core_title = extract_ooxml_core_title(&archive)?;

    let (items, max_page) = parse_document_xml(&document_xml)?;

    let mut headings = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut tables = Vec::new();
    let mut raw_chunks: Vec<(u32, Vec<String>, String)> = Vec::new();
    let mut inferred_title: Option<String> = None;

    for item in items {
        match item {
            BodyItem::Paragraph {
                page_no,
                heading_level,
                text,
            } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some(level) = heading_level {
                    while heading_stack
                        .last()
                        .is_some_and(|(existing_level, _)| *existing_level >= level)
                    {
                        heading_stack.pop();
                    }
                    heading_stack.push((level, trimmed.to_string()));
                    headings.push(trimmed.to_string());
                    if inferred_title.is_none() {
                        inferred_title = Some(trimmed.to_string());
                    }
                }
                let heading_path: Vec<String> =
                    heading_stack.iter().map(|(_, h)| h.clone()).collect();
                raw_chunks.push((page_no, heading_path, trimmed.to_string()));
            }
            BodyItem::Table { page_no, rows } => {
                if rows.is_empty() {
                    continue;
                }
                let mut iter = rows.into_iter();
                let headers = iter.next().unwrap_or_default();
                let data_rows: Vec<Vec<String>> = iter.collect();
                let table_index = tables.len();

                let mut summary_lines = Vec::new();
                if !headers.is_empty() {
                    summary_lines.push(headers.join(" | "));
                }
                for row in &data_rows {
                    summary_lines.push(row.join(" | "));
                }
                let table_text = summary_lines.join("\n");

                tables.push(DocIrTable {
                    table_index,
                    page_no,
                    locator: String::new(),
                    name: None,
                    headers,
                    rows: data_rows,
                });

                if !table_text.trim().is_empty() {
                    let heading_path: Vec<String> =
                        heading_stack.iter().map(|(_, h)| h.clone()).collect();
                    raw_chunks.push((page_no, heading_path, table_text));
                }
            }
        }
    }

    let chunks = finalize_chunks(raw_chunks);
    let title = core_title.or(inferred_title).unwrap_or_default();

    Ok(DocIr {
        format: DocFormat::Docx,
        title,
        page_count: max_page.max(1),
        headings,
        tables,
        chunks,
        markdown_summary: String::new(),
        sha256,
    }
    .finalize())
}

fn parse_document_xml(xml: &str) -> OfficeResult<(Vec<BodyItem>, u32)> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut items = Vec::new();
    let mut current_page: u32 = 1;

    let mut in_paragraph = false;
    let mut in_text = false;
    let mut para_text = String::new();
    let mut para_heading_level: Option<usize> = None;

    let mut table_depth: usize = 0;
    let mut current_table_rows: Vec<Vec<String>> = Vec::new();
    let mut current_table_page: u32 = 1;
    let mut in_row = false;
    let mut current_row_cells: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut current_cell_paragraphs: Vec<String> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"tbl" => {
                    if table_depth == 0 {
                        current_table_rows.clear();
                        current_table_page = current_page;
                    }
                    table_depth += 1;
                }
                b"tr" if table_depth == 1 => {
                    in_row = true;
                    current_row_cells.clear();
                }
                b"tc" if table_depth == 1 && in_row => {
                    in_cell = true;
                    current_cell_paragraphs.clear();
                }
                b"p" => {
                    in_paragraph = true;
                    para_text.clear();
                    para_heading_level = None;
                }
                b"pStyle" if in_paragraph && table_depth == 0 => {
                    if let Some(style) = extract_val_attr(e)? {
                        para_heading_level = detect_heading_level(&style);
                    }
                }
                b"t" if in_paragraph => {
                    in_text = true;
                }
                b"br" => {
                    if is_page_break_element(e)? {
                        current_page = current_page.saturating_add(1);
                    } else if in_paragraph {
                        para_text.push('\n');
                    }
                }
                b"lastRenderedPageBreak" => {
                    current_page = current_page.saturating_add(1);
                }
                b"tab" if in_paragraph => {
                    para_text.push('\t');
                }
                _ => {}
            },
            Ok(Event::Empty(ref e)) => match e.local_name().as_ref() {
                b"pStyle" if in_paragraph && table_depth == 0 => {
                    if let Some(style) = extract_val_attr(e)? {
                        para_heading_level = detect_heading_level(&style);
                    }
                }
                b"br" => {
                    if is_page_break_element(e)? {
                        current_page = current_page.saturating_add(1);
                    } else if in_paragraph {
                        para_text.push('\n');
                    }
                }
                b"lastRenderedPageBreak" => {
                    current_page = current_page.saturating_add(1);
                }
                b"tab" if in_paragraph => {
                    para_text.push('\t');
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_text => {
                let decoded = e
                    .unescape()
                    .map_err(|err| OfficeError::Xml(format!("docx text unescape: {err}")))?;
                para_text.push_str(&decoded);
            }
            Ok(Event::CData(e)) if in_text => {
                let text = std::str::from_utf8(e.as_ref())
                    .map_err(|err| OfficeError::Utf8(format!("docx cdata utf8: {err}")))?;
                para_text.push_str(text);
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => {
                    in_text = false;
                }
                b"p" if in_paragraph => {
                    in_paragraph = false;
                    let text = std::mem::take(&mut para_text);
                    let heading_level = para_heading_level.take();
                    if table_depth == 0 {
                        items.push(BodyItem::Paragraph {
                            page_no: current_page,
                            heading_level,
                            text,
                        });
                    } else if in_cell {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            current_cell_paragraphs.push(trimmed.to_string());
                        }
                    }
                }
                b"tc" if table_depth == 1 && in_cell => {
                    in_cell = false;
                    let cell_text = current_cell_paragraphs.join("\n");
                    current_row_cells.push(cell_text);
                }
                b"tr" if table_depth == 1 && in_row => {
                    in_row = false;
                    let row = std::mem::take(&mut current_row_cells);
                    if !row.is_empty() {
                        current_table_rows.push(row);
                    }
                }
                b"tbl" if table_depth > 0 => {
                    table_depth -= 1;
                    if table_depth == 0 {
                        let rows = std::mem::take(&mut current_table_rows);
                        items.push(BodyItem::Table {
                            page_no: current_table_page,
                            rows,
                        });
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse word/document.xml: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok((items, current_page))
}

fn extract_val_attr(e: &BytesStart<'_>) -> OfficeResult<Option<String>> {
    for attr_res in e.attributes() {
        let attr =
            attr_res.map_err(|err| OfficeError::Xml(format!("docx attribute error: {err}")))?;
        if attr.key.local_name().as_ref() == b"val" {
            let decoded = attr
                .unescape_value()
                .map_err(|err| OfficeError::Xml(format!("docx attr unescape: {err}")))?;
            return Ok(Some(decoded.into_owned()));
        }
    }
    Ok(None)
}

fn is_page_break_element(e: &BytesStart<'_>) -> OfficeResult<bool> {
    for attr_res in e.attributes() {
        let attr =
            attr_res.map_err(|err| OfficeError::Xml(format!("docx br attribute error: {err}")))?;
        if attr.key.local_name().as_ref() == b"type" {
            let decoded = attr
                .unescape_value()
                .map_err(|err| OfficeError::Xml(format!("docx br attr unescape: {err}")))?;
            return Ok(decoded.eq_ignore_ascii_case("page"));
        }
    }
    Ok(false)
}

fn detect_heading_level(style: &str) -> Option<usize> {
    let normalized = style
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '_', '-'], "");
    match normalized.as_str() {
        "title" => Some(1),
        "subtitle" => Some(2),
        "heading1" | "1" => Some(1),
        "heading2" | "2" => Some(2),
        "heading3" | "3" => Some(3),
        "heading4" | "4" => Some(4),
        "heading5" | "5" => Some(5),
        "heading6" | "6" => Some(6),
        _ => None,
    }
}

fn finalize_chunks(raw_chunks: Vec<(u32, Vec<String>, String)>) -> Vec<DocIrChunk> {
    let mut page_totals: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for (page_no, _, _) in &raw_chunks {
        *page_totals.entry(*page_no).or_insert(0) += 1;
    }

    let mut page_cursors: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    raw_chunks
        .into_iter()
        .enumerate()
        .map(|(chunk_index, (page_no, heading_path, text))| {
            let slot = *page_cursors.get(&page_no).unwrap_or(&0);
            page_cursors.insert(page_no, slot + 1);
            let total = *page_totals.get(&page_no).unwrap_or(&1);
            DocIrChunk {
                chunk_index,
                page_no,
                block_index: 0,
                locator: String::new(),
                heading_path,
                bbox: normalized_flow_bbox(slot, total),
                text,
            }
        })
        .collect()
}

/// Generates a standards-compliant OOXML `.docx` archive in memory.
pub fn generate_docx_bytes(
    title: &str,
    paragraphs: &[String],
    tables: &[DocIrTable],
) -> OfficeResult<Vec<u8>> {
    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>"#;

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>"#;

    let doc_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;

    let styles_xml = build_styles_xml()?;
    let core_xml = build_core_xml(title)?;
    let document_xml = build_document_xml(title, paragraphs, tables)?;

    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        for (path, body) in [
            ("[Content_Types].xml", content_types.as_bytes()),
            ("_rels/.rels", root_rels.as_bytes()),
            ("docProps/core.xml", core_xml.as_bytes()),
            ("word/_rels/document.xml.rels", doc_rels.as_bytes()),
            ("word/styles.xml", styles_xml.as_bytes()),
            ("word/document.xml", document_xml.as_bytes()),
        ] {
            writer
                .start_file(path, options)
                .map_err(|err| OfficeError::Zip(format!("write docx entry '{path}': {err}")))?;
            writer.write_all(body)?;
        }

        writer
            .finish()
            .map_err(|err| OfficeError::Zip(format!("finish docx zip: {err}")))?;
    }

    Ok(cursor.into_inner())
}

fn build_core_xml(title: &str) -> OfficeResult<String> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let mut root = BytesStart::new("cp:coreProperties");
    root.push_attribute((
        "xmlns:cp",
        "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
    ));
    root.push_attribute(("xmlns:dc", "http://purl.org/dc/elements/1.1/"));
    writer
        .write_event(Event::Start(root))
        .map_err(xml_write_err)?;

    let clean_title = sanitize_xml_text(title);
    writer
        .write_event(Event::Start(BytesStart::new("dc:title")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Text(BytesText::new(&clean_title)))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("dc:title")))
        .map_err(xml_write_err)?;

    writer
        .write_event(Event::End(BytesEnd::new("cp:coreProperties")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
}

fn build_styles_xml() -> OfficeResult<String> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let mut root = BytesStart::new("w:styles");
    root.push_attribute(("xmlns:w", W_NS));
    writer
        .write_event(Event::Start(root))
        .map_err(xml_write_err)?;

    for (style_id, display_name) in [
        ("Normal", "Normal"),
        ("Heading1", "heading 1"),
        ("Heading2", "heading 2"),
        ("Heading3", "heading 3"),
        ("Heading4", "heading 4"),
        ("Heading5", "heading 5"),
        ("Heading6", "heading 6"),
    ] {
        let mut style = BytesStart::new("w:style");
        style.push_attribute(("w:type", "paragraph"));
        style.push_attribute(("w:styleId", style_id));
        writer
            .write_event(Event::Start(style))
            .map_err(xml_write_err)?;

        let mut name_el = BytesStart::new("w:name");
        name_el.push_attribute(("w:val", display_name));
        writer
            .write_event(Event::Empty(name_el))
            .map_err(xml_write_err)?;

        writer
            .write_event(Event::End(BytesEnd::new("w:style")))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("w:styles")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
}

fn build_document_xml(
    title: &str,
    paragraphs: &[String],
    tables: &[DocIrTable],
) -> OfficeResult<String> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let mut doc = BytesStart::new("w:document");
    doc.push_attribute(("xmlns:w", W_NS));
    writer
        .write_event(Event::Start(doc))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Start(BytesStart::new("w:body")))
        .map_err(xml_write_err)?;

    if !title.trim().is_empty() {
        write_paragraph(&mut writer, title, Some("Heading1"))?;
    }

    for para in paragraphs {
        write_paragraph(&mut writer, para, None)?;
    }

    for table in tables {
        if let Some(name) = table.name.as_deref().filter(|n| !n.trim().is_empty()) {
            write_paragraph(&mut writer, name, Some("Heading2"))?;
        }
        write_table(&mut writer, table)?;
    }

    writer
        .write_event(Event::Empty(BytesStart::new("w:sectPr")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("w:body")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("w:document")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
}

fn write_paragraph<W: Write>(
    writer: &mut Writer<W>,
    text: &str,
    style: Option<&str>,
) -> OfficeResult<()> {
    let clean = sanitize_xml_text(text);
    writer
        .write_event(Event::Start(BytesStart::new("w:p")))
        .map_err(xml_write_err)?;

    if let Some(style_id) = style {
        writer
            .write_event(Event::Start(BytesStart::new("w:pPr")))
            .map_err(xml_write_err)?;
        let mut pstyle = BytesStart::new("w:pStyle");
        pstyle.push_attribute(("w:val", style_id));
        writer
            .write_event(Event::Empty(pstyle))
            .map_err(xml_write_err)?;
        writer
            .write_event(Event::End(BytesEnd::new("w:pPr")))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::Start(BytesStart::new("w:r")))
        .map_err(xml_write_err)?;
    let lines: Vec<&str> = clean.split('\n').collect();
    for (idx, line) in lines.iter().enumerate() {
        if idx > 0 {
            writer
                .write_event(Event::Empty(BytesStart::new("w:br")))
                .map_err(xml_write_err)?;
        }
        let mut t = BytesStart::new("w:t");
        t.push_attribute(("xml:space", "preserve"));
        writer.write_event(Event::Start(t)).map_err(xml_write_err)?;
        writer
            .write_event(Event::Text(BytesText::new(line)))
            .map_err(xml_write_err)?;
        writer
            .write_event(Event::End(BytesEnd::new("w:t")))
            .map_err(xml_write_err)?;
    }
    writer
        .write_event(Event::End(BytesEnd::new("w:r")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("w:p")))
        .map_err(xml_write_err)?;

    Ok(())
}

fn write_table<W: Write>(writer: &mut Writer<W>, table: &DocIrTable) -> OfficeResult<()> {
    let mut all_rows: Vec<&[String]> = Vec::new();
    if !table.headers.is_empty() {
        all_rows.push(table.headers.as_slice());
    }
    for row in &table.rows {
        all_rows.push(row.as_slice());
    }
    if all_rows.is_empty() {
        return Ok(());
    }

    writer
        .write_event(Event::Start(BytesStart::new("w:tbl")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Empty(BytesStart::new("w:tblPr")))
        .map_err(xml_write_err)?;

    for row in all_rows {
        writer
            .write_event(Event::Start(BytesStart::new("w:tr")))
            .map_err(xml_write_err)?;
        for cell in row {
            writer
                .write_event(Event::Start(BytesStart::new("w:tc")))
                .map_err(xml_write_err)?;
            write_paragraph(writer, cell, None)?;
            writer
                .write_event(Event::End(BytesEnd::new("w:tc")))
                .map_err(xml_write_err)?;
        }
        writer
            .write_event(Event::End(BytesEnd::new("w:tr")))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("w:tbl")))
        .map_err(xml_write_err)?;
    Ok(())
}

fn xml_write_err(err: std::io::Error) -> OfficeError {
    OfficeError::Xml(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docx_generate_and_parse_roundtrip_with_tables_and_escaping() -> OfficeResult<()> {
        let tables = vec![DocIrTable {
            table_index: 0,
            page_no: 1,
            locator: String::new(),
            name: None,
            headers: vec!["Quarter".to_string(), "Revenue (USD)".to_string()],
            rows: vec![
                vec!["Q1".to_string(), "1,250,000".to_string()],
                vec!["Q2".to_string(), "1,480,000".to_string()],
            ],
        }];
        let paragraphs = vec![
            "Executive summary & highlights <2026>.".to_string(),
            "All figures verified offline.".to_string(),
        ];

        let bytes = generate_docx_bytes("Annual Report & Audit", &paragraphs, &tables)?;
        let ir = parse_docx(&bytes)?;

        assert_eq!(ir.format, DocFormat::Docx);
        assert_eq!(ir.title, "Annual Report & Audit");
        assert_eq!(ir.page_count, 1);
        assert_eq!(ir.headings, vec!["Annual Report & Audit"]);
        assert_eq!(ir.tables.len(), 1);
        assert_eq!(ir.tables[0].headers, vec!["Quarter", "Revenue (USD)"]);
        assert_eq!(ir.tables[0].rows.len(), 2);
        assert_eq!(ir.tables[0].rows[1], vec!["Q2", "1,480,000"]);
        assert!(
            ir.chunks
                .iter()
                .any(|c| c.text == "Executive summary & highlights <2026>.")
        );
        assert_eq!(ir.chunks[1].heading_path, vec!["Annual Report & Audit"]);
        assert_eq!(ir.sha256, sha256_hex(&bytes));
        Ok(())
    }

    #[test]
    fn docx_parses_multi_level_headings_and_page_breaks() -> OfficeResult<()> {
        let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter 1</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Section 1.1</w:t></w:r></w:p>
    <w:p><w:r><w:t>Body text on page 1.</w:t></w:r></w:p>
    <w:p><w:r><w:br w:type="page"/><w:t>Body text on page 2.</w:t></w:r></w:p>
  </w:body>
</w:document>"#;

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer
                .start_file("word/document.xml", options)
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
            writer.write_all(doc_xml.as_bytes())?;
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }

        let ir = parse_docx(&cursor.into_inner())?;
        assert_eq!(ir.page_count, 2);
        assert_eq!(ir.headings, vec!["Chapter 1", "Section 1.1"]);
        let body_p1 = ir
            .chunks
            .iter()
            .find(|c| c.text == "Body text on page 1.")
            .ok_or_else(|| OfficeError::InvalidFormat("missing page 1 chunk".to_string()))?;
        assert_eq!(body_p1.page_no, 1);
        assert_eq!(body_p1.heading_path, vec!["Chapter 1", "Section 1.1"]);
        let body_p2 = ir
            .chunks
            .iter()
            .find(|c| c.text == "Body text on page 2.")
            .ok_or_else(|| OfficeError::InvalidFormat("missing page 2 chunk".to_string()))?;
        assert_eq!(body_p2.page_no, 2);
        assert_eq!(body_p2.locator, "page:2#block:0");
        assert!(ir.markdown_summary.contains("## Page 1"));
        assert!(ir.markdown_summary.contains("## Page 2"));
        Ok(())
    }

    #[test]
    fn docx_roundtrip_handles_cjk_xml_special_chars_headings_and_empty_tables() -> OfficeResult<()>
    {
        let tables = vec![
            DocIrTable {
                table_index: 0,
                page_no: 1,
                locator: String::new(),
                name: Some("核心报价明细 & 条款".to_string()),
                headers: vec![
                    "品名".to_string(),
                    "规格 <参数>".to_string(),
                    "单价 (USD)".to_string(),
                ],
                rows: vec![vec![
                    "精密传感器 \"Pro\" & 'V2'".to_string(),
                    "A < B && C > D".to_string(),
                    "1,250.50".to_string(),
                ]],
            },
            DocIrTable {
                table_index: 1,
                page_no: 1,
                locator: String::new(),
                name: None,
                headers: Vec::new(),
                rows: Vec::new(),
            },
        ];
        let paragraphs = vec![
            "甲方：深圳智造科技有限公司 & 研发中心".to_string(),
            "备注：支持 <UTF-8> 中文、\"双引号\" 与 '单引号'。\n第二行说明。".to_string(),
        ];

        let bytes = generate_docx_bytes("2026年度采购合同 <终版>", &paragraphs, &tables)?;
        let ir = parse_docx(&bytes)?;

        assert_eq!(ir.title, "2026年度采购合同 <终版>");
        assert_eq!(
            ir.headings,
            vec!["2026年度采购合同 <终版>", "核心报价明细 & 条款"]
        );
        assert_eq!(ir.tables.len(), 1);
        assert_eq!(ir.tables[0].locator, "page:1#table:0");
        assert_eq!(ir.tables[0].rows[0][0], "精密传感器 \"Pro\" & 'V2'");
        assert_eq!(ir.tables[0].rows[0][1], "A < B && C > D");
        assert_eq!(ir.chunks[0].locator, "page:1#block:0");
        assert_eq!(ir.chunks[0].block_index, 0);
        assert_eq!(ir.chunks[1].locator, "page:1#block:1");
        assert_eq!(ir.chunks[1].block_index, 1);
        assert!(ir.markdown_summary.contains("# 2026年度采购合同 <终版>"));
        assert!(
            ir.markdown_summary
                .contains("| 品名 | 规格 <参数> | 单价 (USD) |")
        );
        assert!(ir.markdown_summary.contains("精密传感器 \"Pro\" & 'V2'"));
        Ok(())
    }

    #[test]
    fn docx_rejects_truncated_xml_cleanly() -> OfficeResult<()> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer
                .start_file("word/document.xml", options)
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
            writer.write_all(b"<w:document><w:body><w:p><w:r><w:t>truncated")?;
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }
        let res = parse_docx(&cursor.into_inner());
        assert!(matches!(res, Err(OfficeError::Xml(_))));
        Ok(())
    }
}
