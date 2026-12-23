//! Inspect cached cell values locally. No spreadsheet runtime or formula execution.
use super::{bad, Result};
use calamine::{Data, DataRef, Reader, SheetType, SheetVisible, Xlsx};
use serde_json::{json, Value};
use std::io::{self, Cursor, Read};

const INVALID: &str = "无法读取工作簿。请确认 XLSX 未加密且内容完整。";
const LARGE: &str = "工作簿解压后过大或结构过于复杂，请下载后查看。";

fn inspect(bytes: &[u8]) -> Result<()> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| bad(INVALID))?;
    if zip.len() > 4096 {
        return Err(bad(LARGE));
    }
    // Enforce the cap on actual decompressed bytes too, not just ZIP metadata.
    let mut budget = 128u64 * 1024 * 1024;
    for i in 0..zip.len() {
        let f = zip.by_index(i).map_err(|_| bad(INVALID))?;
        let size = f.size();
        if size > budget {
            return Err(bad(LARGE));
        }
        if io::copy(&mut f.take(size + 1), &mut io::sink()).map_err(|_| bad(INVALID))? != size {
            return Err(bad(INVALID));
        }
        budget -= size;
    }
    Ok(())
}

fn shown(value: &DataRef<'_>) -> String {
    if let DataRef::DateTime(date) = value {
        let (y, m, d, h, min, s, _) = date.to_ymd_hms_milli();
        if date.is_duration() {
            return format!(
                "{:02}:{min:02}:{s:02}",
                (date.as_f64() * 24.).floor() as i64
            );
        }
        let day = format!("{y:04}-{m:02}-{d:02}");
        return if (h, min, s) == (0, 0, 0) {
            day
        } else {
            format!("{day} {h:02}:{min:02}:{s:02}")
        };
    }
    Data::from(value.clone()).to_string()
}

// Keep the validated file and shared strings, never a collection of decoded grids.
pub(super) struct Workbook {
    pub(super) names: Vec<String>,
    book: Xlsx<Cursor<Vec<u8>>>,
}

impl Workbook {
    pub(super) fn open(bytes: Vec<u8>) -> Result<Self> {
        inspect(&bytes)?;
        let book = Xlsx::new(Cursor::new(bytes)).map_err(|_| bad(INVALID))?;
        let names: Vec<_> = book
            .sheets_metadata()
            .iter()
            .filter(|s| s.typ == SheetType::WorkSheet && s.visible == SheetVisible::Visible)
            .map(|s| s.name.clone())
            .collect();
        if names.is_empty() {
            return Err(bad("工作簿中没有可见的工作表。"));
        }
        Ok(Self { names, book })
    }

    pub(super) fn sheet(&mut self, index: usize) -> Result<Value> {
        let name = self
            .names
            .get(index)
            .ok_or_else(|| bad("工作表索引无效。"))?;
        let mut budget = 6 * 1024 * 1024usize;
        let mut cells = self
            .book
            .worksheet_cells_reader(name)
            .map_err(|_| bad(INVALID))?;
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut truncated = false;
        let mut scanned = 0;
        while let Some(cell) = cells.next_cell().map_err(|_| bad(INVALID))? {
            let (r, c) = cell.get_position();
            scanned += 1;
            if r >= 1000 || scanned > 200000 {
                truncated = true;
                break;
            }
            if c >= 100 {
                truncated = true;
                continue;
            }
            if matches!(cell.get_value(), DataRef::Empty) {
                continue;
            }
            let mut text = shown(cell.get_value());
            if text.len() > 8192 {
                text = text.chars().take(2048).collect::<String>() + "…";
                truncated = true
            }
            let (r, c) = (r as usize, c as usize);
            if rows.len() <= r {
                rows.resize_with(r + 1, Vec::new);
            }
            let row = &mut rows[r];
            let cost = text.len() + 16 * (c + 1).saturating_sub(row.len());
            if cost > budget {
                truncated = true;
                break;
            }
            budget -= cost;
            if row.len() <= c {
                row.resize(c + 1, String::new());
            }
            row[c] = text;
        }
        Ok(json!({"name":name, "rows":rows, "truncated":truncated}))
    }
}
