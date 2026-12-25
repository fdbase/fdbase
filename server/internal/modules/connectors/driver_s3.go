package connectors

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var reS3BucketName = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)

const (
	defaultS3Timeout          = 30 * time.Second
	maxS3ListKeysPerPage      = 1000
	maxS3WritebackPayloadSize = 16 << 20 // 16 MiB ceiling for inline writeback payloads
)

// S3Driver is a built-in pure-Go S3-compatible object storage connector driver
// (AWS S3, RustFS, MinIO, SeaweedFS, Cloudflare R2, Tencent COS, Aliyun OSS)
// protected by L1 platform/netsec SSRF rules, egressDomains allowlisting,
// and transient Vault credential injection.
type S3Driver struct {
	policy  netsec.Policy
	timeout time.Duration
}

// NewS3Driver creates an SSRF-protected S3-compatible connector driver.
func NewS3Driver(policy netsec.Policy) *S3Driver {
	return &S3Driver{
		policy:  policy,
		timeout: defaultS3Timeout,
	}
}

func (d *S3Driver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverS3
}

type s3CursorToken struct {
	ContinuationToken string `json:"ct,omitempty"`
	Watermark         string `json:"wm,omitempty"`
	MaxModified       string `json:"max,omitempty"`
}

func (d *S3Driver) buildClient(src *ConnectorSource, secrets map[string]string) (*s3.Client, string, string, func(), error) {
	if src == nil {
		return nil, "", "", nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	u, bucket, prefix, usePathStyle, err := validateS3SourceConfig(src.Config, src.SourceTable, d.policy, src.EgressDomains)
	if err != nil {
		return nil, "", "", nil, err
	}

	region := configString(src.Config, "region")
	if region == "" {
		region = "us-east-1"
	}

	accessKeyID := firstNonEmptySecret(secrets, "access_key_id", "aws_access_key_id", "access_key")
	secretAccessKey := firstNonEmptySecret(secrets, "secret_access_key", "aws_secret_access_key", "secret_key")
	sessionToken := firstNonEmptySecret(secrets, "session_token", "aws_session_token")
	if accessKeyID == "" || secretAccessKey == "" {
		return nil, "", "", nil, &DriverError{
			Retryable: false,
			Err:       fmt.Errorf("%w: s3 driver requires vault secrets access_key_id and secret_access_key", ErrInvalidInput),
		}
	}

	httpClient := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	s3Client := s3.New(s3.Options{
		Region:                     region,
		BaseEndpoint:               aws.String(strings.TrimRight(u.String(), "/")),
		UsePathStyle:               usePathStyle,
		Credentials:                credentials.NewStaticCredentialsProvider(accessKeyID, secretAccessKey, sessionToken),
		HTTPClient:                 httpClient,
		RetryMaxAttempts:           1,
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	})
	return s3Client, bucket, prefix, httpClient.CloseIdleConnections, nil
}

func (d *S3Driver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	s3Client, bucket, prefix, cleanup, err := d.buildClient(src, secrets)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	var (
		contToken string
		watermark string
		maxMod    string
	)
	if req.Cursor != nil {
		rawTok := strings.TrimSpace(req.Cursor.OpaqueToken)
		if rawTok != "" {
			var tok s3CursorToken
			if jsonErr := json.Unmarshal([]byte(rawTok), &tok); jsonErr == nil {
				contToken = strings.TrimSpace(tok.ContinuationToken)
				watermark = strings.TrimSpace(tok.Watermark)
				maxMod = strings.TrimSpace(tok.MaxModified)
			} else {
				contToken = rawTok
				watermark = strings.TrimSpace(req.Cursor.Value)
				maxMod = watermark
			}
		} else if req.SyncMode == extsdk.SyncModeIncrementalCursor {
			watermark = strings.TrimSpace(req.Cursor.Value)
			maxMod = watermark
		}
	}

	var watermarkTime time.Time
	if req.SyncMode == extsdk.SyncModeIncrementalCursor && watermark != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, watermark); pErr == nil {
			watermarkTime = parsed.UTC()
		}
	}
	var maxModTime time.Time
	if maxMod != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, maxMod); pErr == nil {
			maxModTime = parsed.UTC()
		}
	}

	maxKeys := req.BatchSize
	if maxKeys <= 0 {
		maxKeys = defaultSyncBatchSize
	}
	if maxKeys > maxS3ListKeysPerPage {
		maxKeys = maxS3ListKeysPerPage
	}

	input := &s3.ListObjectsV2Input{
		Bucket:  aws.String(bucket),
		MaxKeys: aws.Int32(int32(maxKeys)),
	}
	if prefix != "" {
		input.Prefix = aws.String(prefix)
	}
	if contToken != "" {
		input.ContinuationToken = aws.String(contToken)
	}

	out, err := s3Client.ListObjectsV2(ctx, input)
	if err != nil {
		return nil, mapS3DriverError("s3 list", err, secrets)
	}

	now := time.Now().UTC()
	sourceSystem := "s3:" + src.Slug
	cursorCol := src.CursorColumn
	if cursorCol == "" {
		cursorCol = "last_modified"
	}

	records := make([]extsdk.ProjectedRecord, 0, len(out.Contents))
	for _, obj := range out.Contents {
		key := aws.ToString(obj.Key)
		if key == "" {
			continue
		}
		isDir := strings.HasSuffix(key, "/")
		relPath := strings.TrimPrefix(key, prefix)
		relPath = strings.TrimPrefix(relPath, "/")
		if relPath == "" && isDir {
			continue
		}

		var modTime time.Time
		modTimeStr := ""
		if obj.LastModified != nil {
			modTime = obj.LastModified.UTC()
			modTimeStr = modTime.Format(time.RFC3339Nano)
			if modTime.After(maxModTime) {
				maxModTime = modTime
				maxMod = modTimeStr
			}
		}

		if req.SyncMode == extsdk.SyncModeIncrementalCursor && !watermarkTime.IsZero() && !modTime.IsZero() && !modTime.After(watermarkTime) {
			continue
		}

		etag := cleanObjectETag(aws.ToString(obj.ETag))
		payload := map[string]any{
			"provider":      "s3",
			"bucket":        bucket,
			"key":           key,
			"rel_path":      strings.TrimSuffix(relPath, "/"),
			"size_bytes":    aws.ToInt64(obj.Size),
			"etag":          etag,
			"storage_class": string(obj.StorageClass),
			"is_dir":        isDir,
			"last_modified": modTimeStr,
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: key,
			Data:     payload,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       key,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(payload, false),
				SourceETag:     etag,
			},
		})
	}

	nextToken := strings.TrimSpace(aws.ToString(out.NextContinuationToken))
	hasMore := aws.ToBool(out.IsTruncated) && nextToken != ""

	var nextCursor *extsdk.SyncCursor
	if hasMore {
		rawTok, _ := json.Marshal(s3CursorToken{
			ContinuationToken: nextToken,
			Watermark:         watermark,
			MaxModified:       maxMod,
		})
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorCol,
			Value:       watermark,
			OpaqueToken: string(rawTok),
			UpdatedAt:   now,
		}
	} else if maxMod != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     maxMod,
			UpdatedAt: now,
		}
	}

	return &extsdk.SyncBatchResponse{
		Records:    records,
		NextCursor: nextCursor,
		HasMore:    hasMore,
		Stats: &extsdk.SyncBatchStats{
			Fetched: len(records),
		},
	}, nil
}

func (d *S3Driver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}
	s3Client, bucket, prefix, cleanup, err := d.buildClient(src, secrets)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	op := strings.ToLower(strings.TrimSpace(req.Operation))
	switch op {
	case "put_object", "upload_object":
		key, keyErr := resolveS3ObjectKey(prefix, req.Payload)
		if keyErr != nil {
			return nil, keyErr
		}
		data, contentType, bodyErr := extractWritebackBytes(req.Payload, maxS3WritebackPayloadSize)
		if bodyErr != nil {
			return nil, bodyErr
		}
		putIn := &s3.PutObjectInput{
			Bucket:      aws.String(bucket),
			Key:         aws.String(key),
			Body:        bytes.NewReader(data),
			ContentType: aws.String(contentType),
		}
		if etag := strings.TrimSpace(req.IfMatchETag); etag != "" {
			putIn.IfMatch = aws.String(etag)
		}
		putOut, putErr := s3Client.PutObject(ctx, putIn)
		if putErr != nil {
			return nil, mapS3DriverError("s3 put_object", putErr, secrets)
		}
		newETag := cleanObjectETag(aws.ToString(putOut.ETag))
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: key,
			NewETag:     newETag,
			Result: map[string]any{
				"bucket":       bucket,
				"key":          key,
				"size_bytes":   len(data),
				"content_type": contentType,
				"etag":         newETag,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "delete_object":
		key, keyErr := resolveS3ObjectKey(prefix, req.Payload)
		if keyErr != nil {
			return nil, keyErr
		}
		if _, delErr := s3Client.DeleteObject(ctx, &s3.DeleteObjectInput{
			Bucket: aws.String(bucket),
			Key:    aws.String(key),
		}); delErr != nil {
			return nil, mapS3DriverError("s3 delete_object", delErr, secrets)
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: key,
			Result: map[string]any{
				"bucket":  bucket,
				"key":     key,
				"deleted": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	default:
		return nil, fmt.Errorf("%w: s3 driver does not support writeback operation %q (supported: put_object, upload_object, delete_object)", ErrWritebackUnsupported, req.Operation)
	}
}

func resolveS3UsePathStyle(cfg map[string]any, u *url.URL) bool {
	if cfg != nil {
		if raw, exists := cfg["use_path_style"]; exists && raw != nil {
			if b, ok := raw.(bool); ok {
				return b
			}
		}
	}
	if u != nil {
		hostLower := strings.ToLower(u.Hostname())
		if strings.HasSuffix(hostLower, ".amazonaws.com") && !strings.HasPrefix(hostLower, "s3.") {
			return false
		}
	}
	return true
}

func validateS3SourceConfig(
	cfg map[string]any,
	sourceTable string,
	policy netsec.Policy,
	egressDomains []string,
) (*url.URL, string, string, bool, error) {
	endpoint := configString(cfg, "endpoint")
	if endpoint == "" {
		endpoint = configString(cfg, "base_url")
	}
	if endpoint == "" {
		return nil, "", "", false, fmt.Errorf("%w: s3 driver requires config.endpoint", ErrInvalidInput)
	}
	u, err := ValidateEndpointURL(endpoint, policy, egressDomains)
	if err != nil {
		return nil, "", "", false, err
	}

	bucket := configString(cfg, "bucket")
	if bucket == "" {
		bucket = strings.TrimSpace(sourceTable)
	}
	if err := validateS3BucketName(bucket); err != nil {
		return nil, "", "", false, err
	}

	prefix, err := normalizeS3Prefix(configString(cfg, "prefix"))
	if err != nil {
		return nil, "", "", false, err
	}

	usePathStyle := resolveS3UsePathStyle(cfg, u)
	if !usePathStyle {
		vhost := bucket + "." + u.Hostname()
		if err := ValidateEgressDomain(vhost, egressDomains); err != nil {
			return nil, "", "", false, err
		}
		if netsec.IsBlockedMetadataHost(vhost) {
			return nil, "", "", false, fmt.Errorf("%w: virtual-hosted s3 host %q is blocked", ErrSSRFBlocked, vhost)
		}
	}
	return u, bucket, prefix, usePathStyle, nil
}

func validateS3BucketName(bucket string) error {
	b := strings.TrimSpace(bucket)
	if b == "" {
		return fmt.Errorf("%w: s3 driver requires config.bucket (or non-empty source_table)", ErrInvalidInput)
	}
	if !reS3BucketName.MatchString(b) || strings.Contains(b, "..") || strings.Contains(b, ".-") || strings.Contains(b, "-.") {
		return fmt.Errorf("%w: invalid s3 bucket name %q (must match RFC/S3 lowercase DNS bucket charset [a-z0-9.-], 3-63 chars)", ErrInvalidInput, bucket)
	}
	return nil
}

func normalizeS3Prefix(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", nil
	}
	clean, err := validateRelativeObjectPath(p)
	if err != nil {
		return "", fmt.Errorf("%w: invalid s3 prefix: %v", ErrInvalidInput, err)
	}
	if strings.HasSuffix(p, "/") {
		return clean + "/", nil
	}
	return clean, nil
}

func resolveS3ObjectKey(prefix string, payload map[string]any) (string, error) {
	rawKey := configString(payload, "key")
	useDirectKey := rawKey != ""
	if rawKey == "" {
		rawKey = configString(payload, "rel_path")
	}
	if rawKey == "" {
		rawKey = configString(payload, "path")
	}
	if rawKey == "" {
		return "", fmt.Errorf("%w: s3 writeback payload requires key, rel_path, or path", ErrInvalidInput)
	}
	clean, err := validateRelativeObjectPath(rawKey)
	if err != nil {
		return "", err
	}
	if prefix == "" {
		return clean, nil
	}
	normPrefix := strings.TrimSuffix(prefix, "/")
	if useDirectKey {
		if strings.HasSuffix(prefix, "/") {
			if !strings.HasPrefix(clean, normPrefix+"/") {
				return "", fmt.Errorf("%w: s3 key %q escapes configured prefix %q", ErrInvalidInput, clean, prefix)
			}
		} else if clean != normPrefix && !strings.HasPrefix(clean, normPrefix+"/") {
			return "", fmt.Errorf("%w: s3 key %q escapes configured prefix %q", ErrInvalidInput, clean, prefix)
		}
		return clean, nil
	}
	if clean == normPrefix || strings.HasPrefix(clean, normPrefix+"/") {
		return clean, nil
	}
	return normPrefix + "/" + clean, nil
}

func validateRelativeObjectPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: object path is required", ErrInvalidInput)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", fmt.Errorf("%w: object path contains control characters", ErrInvalidInput)
		}
	}
	if strings.Contains(trimmed, "\\") {
		return "", fmt.Errorf("%w: object path must not contain backslashes", ErrInvalidInput)
	}
	trimmed = strings.TrimPrefix(trimmed, "/")
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: path traversal segment '..' is forbidden", ErrInvalidInput)
		}
	}
	cleaned := strings.TrimPrefix(path.Clean("/"+trimmed), "/")
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("%w: invalid object path %q", ErrInvalidInput, raw)
	}
	return cleaned, nil
}

func extractWritebackBytes(payload map[string]any, maxBytes int) ([]byte, string, error) {
	contentType := configString(payload, "content_type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if rawB64, ok := payload["content_base64"].(string); ok && rawB64 != "" {
		data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rawB64))
		if err != nil {
			return nil, "", fmt.Errorf("%w: invalid content_base64: %v", ErrInvalidInput, err)
		}
		if len(data) > maxBytes {
			return nil, "", fmt.Errorf("%w: writeback payload exceeds %d bytes", ErrInvalidInput, maxBytes)
		}
		return data, contentType, nil
	}
	if rawText, ok := payload["content"].(string); ok {
		data := []byte(rawText)
		if len(data) > maxBytes {
			return nil, "", fmt.Errorf("%w: writeback payload exceeds %d bytes", ErrInvalidInput, maxBytes)
		}
		return data, contentType, nil
	}
	return nil, "", fmt.Errorf("%w: writeback payload requires 'content' or 'content_base64'", ErrInvalidInput)
}

func firstNonEmptySecret(secrets map[string]string, keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(secrets[k]); v != "" {
			return v
		}
	}
	return ""
}

func cleanObjectETag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	return strings.Trim(s, "\"")
}

func mapS3DriverError(op string, err error, secrets map[string]string) error {
	if err == nil {
		return nil
	}
	if netsec.IsSSRFBlocked(err) || errors.Is(err, ErrSSRFBlocked) {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, scrubSecrets(err.Error(), secrets))
	}
	if errors.Is(err, ErrEgressDenied) {
		return err
	}
	var respErr *smithyhttp.ResponseError
	if errors.As(err, &respErr) && respErr.Response != nil {
		code := respErr.HTTPStatusCode()
		if code == http.StatusPreconditionFailed {
			return fmt.Errorf("%w: %s returned HTTP %d", ErrStaleETag, op, code)
		}
		retryable := code == http.StatusTooManyRequests || code == http.StatusRequestTimeout || code >= 500
		return &DriverError{
			Retryable: retryable,
			Message:   fmt.Sprintf("%s returned HTTP %d", op, code),
		}
	}
	return &DriverError{
		Retryable: true,
		Message:   fmt.Sprintf("%s failed: %s", op, scrubSecrets(err.Error(), secrets)),
		Err:       err,
	}
}
