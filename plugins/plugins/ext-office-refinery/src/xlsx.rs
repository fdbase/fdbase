//! Pure-Rust OOXML `.xlsx` parser and generator built on `zip` + `quick-xml`.

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Write};

use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use quick_xml::{Reader, Writer};
use serde::{Deserialize, Serialize};
use zip::CompressionMethod;
use zip::write::SimpleFileOptions;

use crate::docir::{
    DocFormat, DocIr, DocIrChunk, DocIrTable, OfficeError, OfficeResult, SafeZipArchive,
    extract_ooxml_core_title, normalized_flow_bbox, sanitize_xml_text, sha256_hex,
    validate_xml_safety,
};

const SPREADSHEET_NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE_REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";

/// Input specification for a single worksheet when generating a multi-sheet `.xlsx` workbook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct XlsxSheetInput {
    pub name: String,
    #[serde(default)]
    pub headers: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone)]
struct SheetMeta {
    name: String,
    rel_id: Option<String>,
    sheet_index: usize,
}

/// Parses an `.xlsx` archive into a normalized [`DocIr`].
pub fn parse_xlsx(bytes: &[u8]) -> OfficeResult<DocIr> {
    let sha256 = sha256_hex(bytes);
    let archive = SafeZipArchive::from_bytes(bytes)?;

    let workbook_xml = archive.get_utf8("xl/workbook.xml")?.ok_or_else(|| {
        OfficeError::InvalidFormat("XLSX archive missing required 'xl/workbook.xml'".to_string())
    })?;
    validate_xml_safety(&workbook_xml, "xl/workbook.xml")?;
    let core_title = extract_ooxml_core_title(&archive)?;
    let shared_strings = match archive.get_utf8("xl/sharedStrings.xml")? {
        Some(xml) => {
            validate_xml_safety(&xml, "xl/sharedStrings.xml")?;
            parse_shared_strings(&xml)?
        }
        None => Vec::new(),
    };
    let rels = match archive.get_utf8("xl/_rels/workbook.xml.rels")? {
        Some(xml) => {
            validate_xml_safety(&xml, "xl/_rels/workbook.xml.rels")?;
            parse_workbook_rels(&xml)?
        }
        None => HashMap::new(),
    };
    let sheets = parse_workbook_sheets(&workbook_xml)?;

    let sheet_targets = resolve_sheet_targets(&archive, &sheets, &rels);

    let mut headings = Vec::new();
    let mut tables = Vec::new();
    let mut chunks = Vec::new();
    let mut first_sheet_name: Option<String> = None;

    for (idx, (sheet_name, path)) in sheet_targets.iter().enumerate() {
        let page_no = u32::try_from(idx + 1).unwrap_or(u32::MAX);
        if first_sheet_name.is_none() {
            first_sheet_name = Some(sheet_name.clone());
        }
        headings.push(sheet_name.clone());

        let Some(sheet_xml) = archive.get_utf8(path)? else {
            continue;
        };
        validate_xml_safety(&sheet_xml, path)?;
        let rows = parse_worksheet_rows(&sheet_xml, &shared_strings)?;
        if rows.is_empty() {
            continue;
        }

        let mut row_iter = rows.into_iter();
        let headers = row_iter.next().unwrap_or_default();
        let data_rows: Vec<Vec<String>> = row_iter.collect();

        let mut chunk_lines = Vec::new();
        if !headers.is_empty() {
            chunk_lines.push(headers.join(" | "));
        }
        for row in &data_rows {
            chunk_lines.push(row.join(" | "));
        }

        let table_index = tables.len();
        tables.push(DocIrTable {
            table_index,
            page_no,
            locator: String::new(),
            name: Some(sheet_name.clone()),
            headers,
            rows: data_rows,
        });

        let chunk_index = chunks.len();
        chunks.push(DocIrChunk {
            chunk_index,
            page_no,
            block_index: 0,
            locator: String::new(),
            heading_path: vec![sheet_name.clone()],
            bbox: normalized_flow_bbox(0, 1),
            text: chunk_lines.join("\n"),
        });
    }

    let page_count = u32::try_from(sheet_targets.len().max(1)).unwrap_or(1);
    let title = core_title.or(first_sheet_name).unwrap_or_default();

    Ok(DocIr {
        format: DocFormat::Xlsx,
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

fn resolve_sheet_targets(
    archive: &SafeZipArchive,
    sheets: &[SheetMeta],
    rels: &HashMap<String, String>,
) -> Vec<(String, String)> {
    let mut resolved = Vec::new();
    for sheet in sheets {
        let target = sheet
            .rel_id
            .as_deref()
            .and_then(|rid| rels.get(rid))
            .map(|t| normalize_xl_target(t))
            .unwrap_or_else(|| format!("xl/worksheets/sheet{}.xml", sheet.sheet_index + 1));
        if archive.get(&target).is_some() {
            resolved.push((sheet.name.clone(), target));
        }
    }

    if !resolved.is_empty() {
        return resolved;
    }

    // Fallback: discover xl/worksheets/sheet*.xml directly in numeric order.
    let mut discovered: Vec<(usize, String)> = archive
        .iter()
        .filter_map(|(name, _)| {
            let suffix = name.strip_prefix("xl/worksheets/sheet")?;
            let num_str = suffix.strip_suffix(".xml")?;
            let num = num_str.parse::<usize>().ok()?;
            Some((num, name.to_string()))
        })
        .collect();
    discovered.sort_by_key(|(num, _)| *num);
    discovered
        .into_iter()
        .map(|(num, path)| (format!("Sheet{num}"), path))
        .collect()
}

fn normalize_xl_target(target: &str) -> String {
    let trimmed = target.trim_start_matches('/');
    if trimmed.starts_with("xl/") {
        trimmed.to_string()
    } else {
        format!("xl/{trimmed}")
    }
}

fn parse_workbook_sheets(xml: &str) -> OfficeResult<Vec<SheetMeta>> {
    let mut reader = Reader::from_str(xml);
    let mut sheets = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e) | Event::Empty(ref e))
                if e.local_name().as_ref() == b"sheet" =>
            {
                let mut name = String::new();
                let mut rel_id = None;
                for attr_res in e.attributes() {
                    let attr = attr_res
                        .map_err(|err| OfficeError::Xml(format!("workbook sheet attr: {err}")))?;
                    let local = attr.key.local_name();
                    let val = attr.unescape_value().map_err(|err| {
                        OfficeError::Xml(format!("workbook attr unescape: {err}"))
                    })?;
                    match local.as_ref() {
                        b"name" => name = val.into_owned(),
                        b"id" => rel_id = Some(val.into_owned()),
                        _ => {}
                    }
                }
                let sheet_index = sheets.len();
                if name.is_empty() {
                    name = format!("Sheet{}", sheet_index + 1);
                }
                sheets.push(SheetMeta {
                    name,
                    rel_id,
                    sheet_index,
                });
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse xl/workbook.xml: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok(sheets)
}

fn parse_workbook_rels(xml: &str) -> OfficeResult<HashMap<String, String>> {
    let mut reader = Reader::from_str(xml);
    let mut map = HashMap::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e) | Event::Empty(ref e))
                if e.local_name().as_ref() == b"Relationship" =>
            {
                let mut id = None;
                let mut target = None;
                for attr_res in e.attributes() {
                    let attr = attr_res
                        .map_err(|err| OfficeError::Xml(format!("workbook rels attr: {err}")))?;
                    let val = attr
                        .unescape_value()
                        .map_err(|err| OfficeError::Xml(format!("rels unescape: {err}")))?;
                    match attr.key.local_name().as_ref() {
                        b"Id" => id = Some(val.into_owned()),
                        b"Target" => target = Some(val.into_owned()),
                        _ => {}
                    }
                }
                if let (Some(id), Some(target)) = (id, target) {
                    map.insert(id, target);
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse xl/_rels/workbook.xml.rels: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok(map)
}

fn parse_shared_strings(xml: &str) -> OfficeResult<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut strings = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut current = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"si" => {
                    in_si = true;
                    current.clear();
                }
                b"t" if in_si => {
                    in_t = true;
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_t => {
                let decoded = e
                    .unescape()
                    .map_err(|err| OfficeError::Xml(format!("sharedStrings text: {err}")))?;
                current.push_str(&decoded);
            }
            Ok(Event::CData(e)) if in_t => {
                let text = std::str::from_utf8(e.as_ref())
                    .map_err(|err| OfficeError::Utf8(format!("sharedStrings cdata: {err}")))?;
                current.push_str(text);
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => in_t = false,
                b"si" if in_si => {
                    in_si = false;
                    strings.push(std::mem::take(&mut current));
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse xl/sharedStrings.xml: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok(strings)
}

fn parse_worksheet_rows(xml: &str, shared_strings: &[String]) -> OfficeResult<Vec<Vec<String>>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut in_row = false;
    let mut current_row: Vec<String> = Vec::new();

    let mut in_cell = false;
    let mut cell_type = String::new();
    let mut cell_col: Option<usize> = None;
    let mut in_v = false;
    let mut in_is = false;
    let mut in_t = false;
    let mut cell_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"row" => {
                    in_row = true;
                    current_row.clear();
                }
                b"c" if in_row => {
                    in_cell = true;
                    cell_type.clear();
                    cell_col = None;
                    cell_buf.clear();
                    for attr_res in e.attributes() {
                        let attr = attr_res
                            .map_err(|err| OfficeError::Xml(format!("xlsx cell attr: {err}")))?;
                        let val = attr.unescape_value().map_err(|err| {
                            OfficeError::Xml(format!("xlsx attr unescape: {err}"))
                        })?;
                        match attr.key.local_name().as_ref() {
                            b"t" => cell_type = val.into_owned(),
                            b"r" => cell_col = parse_col_index(&val),
                            _ => {}
                        }
                    }
                }
                b"v" if in_cell => in_v = true,
                b"is" if in_cell => in_is = true,
                b"t" if in_is => in_t = true,
                _ => {}
            },
            Ok(Event::Text(e)) if in_v || in_t => {
                let decoded = e
                    .unescape()
                    .map_err(|err| OfficeError::Xml(format!("xlsx cell text: {err}")))?;
                cell_buf.push_str(&decoded);
            }
            Ok(Event::CData(e)) if in_v || in_t => {
                let text = std::str::from_utf8(e.as_ref())
                    .map_err(|err| OfficeError::Utf8(format!("xlsx cdata: {err}")))?;
                cell_buf.push_str(text);
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"v" => in_v = false,
                b"t" => in_t = false,
                b"is" => in_is = false,
                b"c" if in_cell => {
                    in_cell = false;
                    let resolved = resolve_cell_value(&cell_type, &cell_buf, shared_strings);
                    let target_col = cell_col.unwrap_or(current_row.len());
                    if target_col >= current_row.len() {
                        current_row.resize(target_col + 1, String::new());
                    }
                    if let Some(slot) = current_row.get_mut(target_col) {
                        *slot = resolved;
                    }
                }
                b"row" if in_row => {
                    in_row = false;
                    let row = std::mem::take(&mut current_row);
                    if row.iter().any(|c| !c.trim().is_empty()) {
                        rows.push(row);
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "failed to parse worksheet xml: {err}"
                )));
            }
            _ => {}
        }
    }

    Ok(rows)
}

fn resolve_cell_value(cell_type: &str, raw: &str, shared_strings: &[String]) -> String {
    match cell_type {
        "s" => raw
            .trim()
            .parse::<usize>()
            .ok()
            .and_then(|idx| shared_strings.get(idx))
            .cloned()
            .unwrap_or_else(|| raw.to_string()),
        "b" => {
            if raw.trim() == "1" {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        _ => raw.to_string(),
    }
}

fn parse_col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut saw_letter = false;
    for byte in cell_ref.bytes() {
        if byte.is_ascii_alphabetic() {
            saw_letter = true;
            let val = usize::from(byte.to_ascii_uppercase() - b'A') + 1;
            col = col.checked_mul(26)?.checked_add(val)?;
        } else {
            break;
        }
    }
    saw_letter.then(|| col.saturating_sub(1))
}

fn col_index_to_letters(mut index: usize) -> String {
    let mut chars = Vec::new();
    loop {
        let rem = (index % 26) as u8;
        chars.push((b'A' + rem) as char);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    chars.into_iter().rev().collect()
}

fn sanitize_sheet_name(raw: &str) -> String {
    let cleaned: String = sanitize_xml_text(raw)
        .trim()
        .trim_matches('\'')
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
        .take(31)
        .collect();
    if cleaned.is_empty() {
        "Sheet1".to_string()
    } else {
        cleaned
    }
}

fn deduplicate_sheet_names(sheets: &[XlsxSheetInput]) -> Vec<String> {
    let mut used: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(sheets.len());

    for (idx, sheet) in sheets.iter().enumerate() {
        let base = if sheet.name.trim().is_empty() {
            format!("Sheet{}", idx + 1)
        } else {
            sanitize_sheet_name(&sheet.name)
        };
        if used.insert(base.to_lowercase()) {
            out.push(base);
            continue;
        }
        let mut suffix_num = 2usize;
        loop {
            let suffix = format!(" ({suffix_num})");
            let max_base_chars = 31usize.saturating_sub(suffix.chars().count());
            let truncated: String = base.chars().take(max_base_chars).collect();
            let candidate = format!("{truncated}{suffix}");
            if used.insert(candidate.to_lowercase()) {
                out.push(candidate);
                break;
            }
            suffix_num = suffix_num.saturating_add(1);
        }
    }

    out
}

/// Generates a single-sheet standards-compliant OOXML `.xlsx` archive in memory.
pub fn generate_xlsx_bytes(
    sheet_name: &str,
    headers: &[String],
    rows: &[Vec<String>],
) -> OfficeResult<Vec<u8>> {
    let sheet = XlsxSheetInput {
        name: sheet_name.to_string(),
        headers: headers.to_vec(),
        rows: rows.to_vec(),
    };
    generate_xlsx_workbook_bytes(&[sheet])
}

/// Generates a multi-sheet standards-compliant OOXML `.xlsx` archive in memory.
pub fn generate_xlsx_workbook_bytes(sheets: &[XlsxSheetInput]) -> OfficeResult<Vec<u8>> {
    if sheets.is_empty() {
        return Err(OfficeError::InvalidFormat(
            "XLSX workbook generation requires at least one worksheet".to_string(),
        ));
    }

    let safe_sheet_names = deduplicate_sheet_names(sheets);

    let mut shared_strings: Vec<String> = Vec::new();
    let mut shared_index: HashMap<String, usize> = HashMap::new();
    let mut intern = |text: &str| -> usize {
        if let Some(&idx) = shared_index.get(text) {
            return idx;
        }
        let idx = shared_strings.len();
        shared_strings.push(text.to_string());
        shared_index.insert(text.to_string(), idx);
        idx
    };

    let mut sheet_xmls: Vec<(String, String)> = Vec::with_capacity(sheets.len());
    for (idx, sheet) in sheets.iter().enumerate() {
        let mut all_rows: Vec<&[String]> = Vec::new();
        if !sheet.headers.is_empty() {
            all_rows.push(sheet.headers.as_slice());
        }
        for row in &sheet.rows {
            all_rows.push(row.as_slice());
        }
        let sheet_xml = build_sheet_xml(&all_rows, &mut intern)?;
        sheet_xmls.push((format!("xl/worksheets/sheet{}.xml", idx + 1), sheet_xml));
    }

    let shared_strings_xml = build_shared_strings_xml(&shared_strings)?;
    let workbook_xml = build_workbook_xml(&safe_sheet_names)?;
    let core_title = safe_sheet_names
        .first()
        .map(String::as_str)
        .unwrap_or("Workbook");
    let core_xml = build_core_xml(core_title)?;

    let mut sheet_overrides = String::new();
    for idx in 0..sheets.len() {
        let part_no = idx + 1;
        sheet_overrides.push_str(&format!(
            "  <Override PartName=\"/xl/worksheets/sheet{part_no}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>\n"
        ));
    }

    let content_types = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\n\
  <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\n\
  <Default Extension=\"xml\" ContentType=\"application/xml\"/>\n\
  <Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>\n\
{sheet_overrides}\
  <Override PartName=\"/xl/sharedStrings.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml\"/>\n\
  <Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/>\n\
  <Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>\n\
</Types>"
    );

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>"#;

    let mut sheet_rels = String::new();
    for idx in 0..sheets.len() {
        let n = idx + 1;
        sheet_rels.push_str(&format!(
            "  <Relationship Id=\"rId{n}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{n}.xml\"/>\n"
        ));
    }
    let shared_rid = sheets.len() + 1;
    let styles_rid = sheets.len() + 2;
    let wb_rels = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
<Relationships xmlns=\"{PKG_REL_NS}\">\n\
{sheet_rels}\
  <Relationship Id=\"rId{shared_rid}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/>\n\
  <Relationship Id=\"rId{styles_rid}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>\n\
</Relationships>"
    );

    let styles_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="{SPREADSHEET_NS}">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>"#
    );

    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        for (path, body) in [
            ("[Content_Types].xml", content_types.as_bytes()),
            ("_rels/.rels", root_rels.as_bytes()),
            ("docProps/core.xml", core_xml.as_bytes()),
            ("xl/workbook.xml", workbook_xml.as_bytes()),
            ("xl/_rels/workbook.xml.rels", wb_rels.as_bytes()),
            ("xl/styles.xml", styles_xml.as_bytes()),
            ("xl/sharedStrings.xml", shared_strings_xml.as_bytes()),
        ] {
            writer
                .start_file(path, options)
                .map_err(|err| OfficeError::Zip(format!("write xlsx entry '{path}': {err}")))?;
            writer.write_all(body)?;
        }

        for (path, xml) in &sheet_xmls {
            writer
                .start_file(path.as_str(), options)
                .map_err(|err| OfficeError::Zip(format!("write xlsx entry '{path}': {err}")))?;
            writer.write_all(xml.as_bytes())?;
        }

        writer
            .finish()
            .map_err(|err| OfficeError::Zip(format!("finish xlsx zip: {err}")))?;
    }

    Ok(cursor.into_inner())
}

fn is_plain_numeric_cell(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed != value {
        return false;
    }
    // Preserve leading zeros like postal codes / IDs ("00123") as strings.
    let unsigned = trimmed.strip_prefix('-').unwrap_or(trimmed);
    if unsigned.len() > 1 && unsigned.starts_with('0') && !unsigned.starts_with("0.") {
        return false;
    }
    trimmed.parse::<f64>().is_ok_and(f64::is_finite)
}

fn build_sheet_xml<F>(all_rows: &[&[String]], intern: &mut F) -> OfficeResult<String>
where
    F: FnMut(&str) -> usize,
{
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let mut ws = BytesStart::new("worksheet");
    ws.push_attribute(("xmlns", SPREADSHEET_NS));
    writer
        .write_event(Event::Start(ws))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Start(BytesStart::new("sheetData")))
        .map_err(xml_write_err)?;

    for (row_idx, row) in all_rows.iter().enumerate() {
        let row_num = (row_idx + 1).to_string();
        let mut row_el = BytesStart::new("row");
        row_el.push_attribute(("r", row_num.as_str()));
        writer
            .write_event(Event::Start(row_el))
            .map_err(xml_write_err)?;

        for (col_idx, cell) in row.iter().enumerate() {
            let clean_cell = sanitize_xml_text(cell);
            let cell_ref = format!("{}{}", col_index_to_letters(col_idx), row_idx + 1);
            let mut c_el = BytesStart::new("c");
            c_el.push_attribute(("r", cell_ref.as_str()));

            if row_idx > 0 && is_plain_numeric_cell(&clean_cell) {
                writer
                    .write_event(Event::Start(c_el))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::Start(BytesStart::new("v")))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::Text(BytesText::new(&clean_cell)))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::End(BytesEnd::new("v")))
                    .map_err(xml_write_err)?;
            } else {
                let s_idx = intern(&clean_cell).to_string();
                c_el.push_attribute(("t", "s"));
                writer
                    .write_event(Event::Start(c_el))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::Start(BytesStart::new("v")))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::Text(BytesText::new(&s_idx)))
                    .map_err(xml_write_err)?;
                writer
                    .write_event(Event::End(BytesEnd::new("v")))
                    .map_err(xml_write_err)?;
            }

            writer
                .write_event(Event::End(BytesEnd::new("c")))
                .map_err(xml_write_err)?;
        }

        writer
            .write_event(Event::End(BytesEnd::new("row")))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("sheetData")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("worksheet")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
}

fn build_shared_strings_xml(strings: &[String]) -> OfficeResult<String> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let count = strings.len().to_string();
    let mut sst = BytesStart::new("sst");
    sst.push_attribute(("xmlns", SPREADSHEET_NS));
    sst.push_attribute(("count", count.as_str()));
    sst.push_attribute(("uniqueCount", count.as_str()));
    writer
        .write_event(Event::Start(sst))
        .map_err(xml_write_err)?;

    for item in strings {
        writer
            .write_event(Event::Start(BytesStart::new("si")))
            .map_err(xml_write_err)?;
        let mut t = BytesStart::new("t");
        t.push_attribute(("xml:space", "preserve"));
        writer.write_event(Event::Start(t)).map_err(xml_write_err)?;
        writer
            .write_event(Event::Text(BytesText::new(item)))
            .map_err(xml_write_err)?;
        writer
            .write_event(Event::End(BytesEnd::new("t")))
            .map_err(xml_write_err)?;
        writer
            .write_event(Event::End(BytesEnd::new("si")))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("sst")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
}

fn build_workbook_xml(sheet_names: &[String]) -> OfficeResult<String> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));
    writer
        .write_event(Event::Decl(BytesDecl::new(
            "1.0",
            Some("UTF-8"),
            Some("yes"),
        )))
        .map_err(xml_write_err)?;

    let mut wb = BytesStart::new("workbook");
    wb.push_attribute(("xmlns", SPREADSHEET_NS));
    wb.push_attribute(("xmlns:r", OFFICE_REL_NS));
    writer
        .write_event(Event::Start(wb))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Start(BytesStart::new("sheets")))
        .map_err(xml_write_err)?;

    for (idx, sheet_name) in sheet_names.iter().enumerate() {
        let sheet_id = (idx + 1).to_string();
        let rel_id = format!("rId{}", idx + 1);
        let mut sheet = BytesStart::new("sheet");
        sheet.push_attribute(("name", sheet_name.as_str()));
        sheet.push_attribute(("sheetId", sheet_id.as_str()));
        sheet.push_attribute(("r:id", rel_id.as_str()));
        writer
            .write_event(Event::Empty(sheet))
            .map_err(xml_write_err)?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("sheets")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::End(BytesEnd::new("workbook")))
        .map_err(xml_write_err)?;

    String::from_utf8(writer.into_inner().into_inner())
        .map_err(|err| OfficeError::Utf8(err.to_string()))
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

    writer
        .write_event(Event::Start(BytesStart::new("dc:title")))
        .map_err(xml_write_err)?;
    writer
        .write_event(Event::Text(BytesText::new(title)))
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

fn xml_write_err(err: std::io::Error) -> OfficeError {
    OfficeError::Xml(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xlsx_generate_and_parse_roundtrip() -> OfficeResult<()> {
        let headers = vec![
            "SKU".to_string(),
            "Product".to_string(),
            "Units".to_string(),
            "Price".to_string(),
        ];
        let rows = vec![
            vec![
                "00101".to_string(),
                "Widget & Bolt".to_string(),
                "42".to_string(),
                "19.95".to_string(),
            ],
            vec![
                "00102".to_string(),
                "Sensor <Pro>".to_string(),
                "15".to_string(),
                "249.5".to_string(),
            ],
        ];

        let bytes = generate_xlsx_bytes("Inventory 2026", &headers, &rows)?;
        let ir = parse_xlsx(&bytes)?;

        assert_eq!(ir.format, DocFormat::Xlsx);
        assert_eq!(ir.title, "Inventory 2026");
        assert_eq!(ir.page_count, 1);
        assert_eq!(ir.headings, vec!["Inventory 2026"]);
        assert_eq!(ir.tables.len(), 1);
        assert_eq!(ir.tables[0].name.as_deref(), Some("Inventory 2026"));
        assert_eq!(ir.tables[0].headers, headers);
        assert_eq!(ir.tables[0].rows, rows);
        assert_eq!(ir.chunks.len(), 1);
        assert!(ir.chunks[0].text.contains("Widget & Bolt"));
        assert_eq!(ir.sha256, sha256_hex(&bytes));
        Ok(())
    }

    #[test]
    fn col_index_roundtrips_beyond_z() {
        for idx in [0, 1, 25, 26, 27, 51, 52, 701, 702] {
            let letters = col_index_to_letters(idx);
            let parsed = parse_col_index(&format!("{letters}12"));
            assert_eq!(parsed, Some(idx), "mismatch for {idx} -> {letters}");
        }
    }

    #[test]
    fn xlsx_parses_inline_strings_booleans_and_sparse_columns() -> OfficeResult<()> {
        let workbook_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>"#;
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Item</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Active</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Alpha</t></is></c>
      <c r="C2" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>"#;

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (path, body) in [
                ("xl/workbook.xml", workbook_xml.as_bytes()),
                ("xl/worksheets/sheet1.xml", sheet_xml.as_bytes()),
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

        let ir = parse_xlsx(&cursor.into_inner())?;
        assert_eq!(ir.tables.len(), 1);
        assert_eq!(ir.tables[0].headers, vec!["Item", "", "Active"]);
        assert_eq!(ir.tables[0].rows, vec![vec!["Alpha", "", "TRUE"]]);
        Ok(())
    }

    #[test]
    fn xlsx_multisheet_cjk_special_chars_and_empty_sheet_roundtrip() -> OfficeResult<()> {
        let sheets = vec![
            XlsxSheetInput {
                name: "财务报表:2026/Q1".to_string(),
                headers: vec!["科目".to_string(), "说明".to_string(), "金额".to_string()],
                rows: vec![
                    vec![
                        "研发 & 测试".to_string(),
                        "含 <标签> 与 \"引号\" 和 '单引号'".to_string(),
                        "12345.67".to_string(),
                    ],
                    vec!["编号".to_string(), "00987".to_string(), "0".to_string()],
                ],
            },
            XlsxSheetInput {
                name: "财务报表:2026/Q1".to_string(),
                headers: vec!["指标".to_string(), "数值".to_string()],
                rows: vec![vec!["毛利率".to_string(), "42.5%".to_string()]],
            },
            XlsxSheetInput {
                name: "空白页".to_string(),
                headers: Vec::new(),
                rows: Vec::new(),
            },
        ];

        let bytes = generate_xlsx_workbook_bytes(&sheets)?;
        let ir = parse_xlsx(&bytes)?;

        assert_eq!(ir.format, DocFormat::Xlsx);
        assert_eq!(ir.page_count, 3);
        assert_eq!(ir.headings.len(), 3);
        assert_eq!(ir.headings[0], "财务报表2026Q1");
        assert_eq!(ir.headings[1], "财务报表2026Q1 (2)");
        assert_eq!(ir.headings[2], "空白页");
        assert_eq!(ir.tables.len(), 2);
        assert_eq!(ir.tables[0].locator, "sheet:1#table:0");
        assert_eq!(ir.tables[1].locator, "sheet:2#table:1");
        assert_eq!(ir.tables[0].rows[0][0], "研发 & 测试");
        assert_eq!(ir.tables[0].rows[0][1], "含 <标签> 与 \"引号\" 和 '单引号'");
        assert_eq!(ir.tables[0].rows[1][1], "00987");
        assert_eq!(ir.chunks.len(), 2);
        assert_eq!(ir.chunks[0].locator, "sheet:1#block:0");
        assert_eq!(ir.chunks[1].locator, "sheet:2#block:0");
        assert!(ir.markdown_summary.contains("财务报表2026Q1"));
        assert!(ir.markdown_summary.contains("研发 & 测试"));
        Ok(())
    }
}
