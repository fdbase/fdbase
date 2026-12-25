package kb

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

// PreviewSheetForView enforces dual-track snapshot isolation for Excel previews:
// read-only callers (or explicit view="published") preview the published immutable snapshot
// whenever published_version_no is set, never leaking unapproved working drafts.
func (s *VFSService) PreviewSheetForView(ctx context.Context, spaceSlug, relPath, effectivePerm, requestedView, sheetName string, offset, limit int) (*SheetPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if !isExcelExtension(cleanPath) {
		return nil, fmt.Errorf("%w: %s is not an xlsx workbook", ErrUnsupportedFormat, cleanPath)
	}
	wantPublished := strings.EqualFold(strings.TrimSpace(requestedView), "published") ||
		aclPermRank(effectivePerm) == aclPermRank(ACLPermRead)
	if wantPublished && s.pool != nil && s.hasGovernanceTables(ctx) {
		space, sErr := s.lookupSpace(ctx, spaceSlug)
		if sErr == nil {
			sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, cleanPath)
			if mErr == nil && !deletedOnly && sf != nil {
				var pubVer sql.NullInt32
				if gErr := s.pool.QueryRow(ctx, `
					SELECT published_version_no
					FROM kb_doc_governance
					WHERE file_id = $1::uuid
				`, sf.ID).Scan(&pubVer); gErr == nil && pubVer.Valid && pubVer.Int32 > 0 {
					raw, vErr := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, int(pubVer.Int32))
					if vErr == nil {
						if s.admission != nil {
							lease, aErr := s.admission.Acquire(ctx, memory.KindExcelize, 0)
							if aErr != nil {
								return nil, aErr
							}
							defer lease.Release()
						}
						return s.previewSheetFromReader(ctx, spaceSlug, cleanPath, sheetName, offset, limit, bytes.NewReader(raw))
					}
				}
			}
		}
	}
	return s.PreviewSheet(ctx, spaceSlug, cleanPath, sheetName, offset, limit)
}

// PreviewSheet streams an Excel workbook via os.Root + excelize/v2 Rows() (never GetRows())
// with strict ZIP/XML bomb limits and RawCellValue=true, returning paginated JSON rows.
func (s *VFSService) PreviewSheet(ctx context.Context, spaceSlug, relPath, sheetName string, offset, limit int) (*SheetPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if !isExcelExtension(cleanPath) {
		return nil, fmt.Errorf("%w: %s is not an xlsx workbook", ErrUnsupportedFormat, cleanPath)
	}

	if s.admission != nil {
		lease, err := s.admission.Acquire(ctx, memory.KindExcelize, 0)
		if err != nil {
			return nil, err
		}
		defer lease.Release()
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	var workbookReader io.Reader
	f, err := handle.root.Open(cleanPath)
	if err != nil {
		if os.IsNotExist(err) && meta != nil && meta.BlobKey != "" && s.blobStore != nil {
			bf, _, memData, bErr := s.openBlobStoreAsset(ctx, meta.BlobKey)
			if bErr != nil {
				return nil, bErr
			}
			if bf != nil {
				defer bf.Close()
				workbookReader = bf
			} else {
				workbookReader = bytes.NewReader(memData)
			}
		} else if os.IsNotExist(err) && meta != nil && meta.StorageID != "" && meta.ExternalID != "" {
			cf, _, memData, cErr := s.openCloudAsset(ctx, meta)
			if cErr != nil {
				return nil, cErr
			}
			if cf != nil {
				defer cf.Close()
				workbookReader = cf
			} else {
				workbookReader = bytes.NewReader(memData)
			}
		} else {
			if os.IsNotExist(err) {
				return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
			}
			return nil, err
		}
	} else {
		defer f.Close()
		workbookReader = f
	}

	return s.previewSheetFromReader(ctx, spaceSlug, cleanPath, sheetName, offset, limit, workbookReader)
}

func (s *VFSService) previewSheetFromReader(ctx context.Context, spaceSlug, cleanPath, sheetName string, offset, limit int, workbookReader io.Reader) (*SheetPreview, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 {
		limit = DefaultSheetPreviewLimit
	}
	if limit > MaxSheetPreviewLimit {
		limit = MaxSheetPreviewLimit
	}

	wb, err := excelize.OpenReader(workbookReader, excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return nil, fmt.Errorf("kb: open workbook %s: %w", cleanPath, err)
	}
	defer wb.Close()

	sheets := wb.GetSheetList()
	if sheets == nil {
		sheets = []string{}
	}
	if len(sheets) == 0 {
		return &SheetPreview{
			SpaceSlug: spaceSlug,
			RelPath:   cleanPath,
			SheetName: "",
			Sheets:    []string{},
			Headers:   []string{},
			Rows:      [][]string{},
			Offset:    offset,
			Limit:     limit,
			TotalRows: 0,
			HasMore:   false,
		}, nil
	}

	targetSheet := strings.TrimSpace(sheetName)
	if targetSheet == "" {
		targetSheet = sheets[0]
	} else {
		found := false
		for _, sh := range sheets {
			if sh == targetSheet {
				found = true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("%w: %s", ErrSheetNotFound, targetSheet)
		}
	}

	rowsIter, err := wb.Rows(targetSheet)
	if err != nil {
		return nil, fmt.Errorf("kb: stream rows for sheet %s: %w", targetSheet, err)
	}
	defer rowsIter.Close()

	headers := make([]string, 0)
	pageRows := make([][]string, 0, min(limit, 64))
	rowIdx := 0

	for rowsIter.Next() {
		if rowIdx%1024 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}

		needCols := rowIdx == 0 || (rowIdx >= offset && len(pageRows) < limit)
		if needCols {
			cols, err := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if err != nil {
				return nil, fmt.Errorf("kb: read row %d of sheet %s: %w", rowIdx, targetSheet, err)
			}
			if cols == nil {
				cols = []string{}
			}
			if rowIdx == 0 {
				headers = append([]string(nil), cols...)
			}
			if rowIdx >= offset && len(pageRows) < limit {
				pageRows = append(pageRows, cols)
			}
		}
		rowIdx++
	}
	if err := rowsIter.Error(); err != nil {
		return nil, fmt.Errorf("kb: rows iterator error: %w", err)
	}

	return &SheetPreview{
		SpaceSlug: spaceSlug,
		RelPath:   cleanPath,
		SheetName: targetSheet,
		Sheets:    sheets,
		Headers:   headers,
		Rows:      pageRows,
		Offset:    offset,
		Limit:     limit,
		TotalRows: rowIdx,
		HasMore:   offset+len(pageRows) < rowIdx,
	}, nil
}
