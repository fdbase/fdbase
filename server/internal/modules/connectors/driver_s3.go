package connectors

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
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

var (
	reSafeS3BucketName  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,61}[a-zA-Z0-9]$`)
	reDNSSafeS3Bucket   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)
)

const (
	defaultS3Timeout   = 30 * time.Second
	defaultS3Region    = "us-east-1"
	maxS3ListBatchSize = 1000
)

// S3Driver is a built-in pure-Go S3-compatible object storage connector driver
// (AWS S3, RustFS, MinIO, SeaweedFS, Cloudflare R2, Aliyun OSS, Tencent COS)
// protected by L1 platform/netsec SSRF rules, egressDomains allowlisting,
// and Vault-encrypted static SigV4 credentials.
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

type s3ResolvedConfig struct {
	endpoint        string
	region          string
	bucket          string
	prefix          string
	usePathStyle    bool
	accessKeyID     string
	secretAccessKey string
	sessionToken    string
}

type s3OpaqueCursor struct {
	Token  string `json:"t,omitempty"`
	Since  string `json:"s,omitempty"`
	MaxMod string `json:"m,omitempty"`
}

func validateS3SourceConfig(
	cfg map[string]any,
	secrets map[string]string,
	sourceTable string,
	policy netsec.Policy,
	egressDomains []string,
) (*s3ResolvedConfig, error) {
	endpoint := configString(cfg, "endpoint")
	if endpoint == "" {
		endpoint = configString(cfg, "base_url")
	}
	if endpoint == "" {
		return nil, fmt.Errorf("%w: s3 driver requires config.endpoint", ErrInvalidInput)
	}
	parsedURL, err := ValidateEndpointURL(endpoint, policy, egressDomains)
	if err != nil {
		return nil, err
	}

	bucket := configString(cfg, "bucket")
	if bucket == "" {
		bucket = strings.TrimSpace(sourceTable)
	}
	if bucket == "" {
		return nil, fmt.Errorf("%w: s3 driver requires config.bucket or source_table", ErrInvalidInput)
	}
	if err := validateS3BucketName(bucket); err != nil {
		return nil, err
	}

	region := configString(cfg, "region")
	if region == "" {
		region = defaultS3Region
	}

	rawPrefix := strings.TrimSpace(configString(cfg, "prefix"))
	if strings.Contains(rawPrefix, "..") {
		return nil, fmt.Errorf("%w: s3 config.prefix must not contain '..'", ErrInvalidInput)
	}
	prefix := strings.Trim(rawPrefix, "/")
	if prefix != "" {
		prefix += "/"
	}

	usePathStyle := true
	if rawPS, exists := cfg["use_path_style"]; exists && rawPS != nil {
		if b, ok := rawPS.(bool); ok {
			usePathStyle = b
		}
	} else {
		hostLower := strings.ToLower(parsedURL.Hostname())
		if strings.HasSuffix(hostLower, ".amazonaws.com") && !strings.HasPrefix(hostLower, "s3.") {
			usePathStyle = false
		}
	}

	// When virtual-hosted-style addressing is active, AWS SDK v2 dials <bucket>.<host>,
	// so validate both DNS-safe bucket syntax and the resulting virtual-hosted URL against
	// netsec SSRF and egress_domains policies.
	if !usePathStyle {
		if len(bucket) < 3 || len(bucket) > 63 || !reDNSSafeS3Bucket.MatchString(bucket) {
			return nil, fmt.Errorf("%w: virtual-hosted s3 bucket %q must be a valid lowercase DNS name (3-63 chars)", ErrInvalidInput, bucket)
		}
		vhostURL := *parsedURL
		vhostHost := bucket + "." + parsedURL.Hostname()
		if p := parsedURL.Port(); p != "" {
			vhostURL.Host = net.JoinHostPort(vhostHost, p)
		} else {
			vhostURL.Host = vhostHost
		}
		if _, err := ValidateEndpointURL(vhostURL.String(), policy, egressDomains); err != nil {
			return nil, err
		}
	}

	accessKeyID := strings.TrimSpace(secrets["access_key_id"])
	if accessKeyID == "" {
		accessKeyID = strings.TrimSpace(secrets["access_key"])
	}
	if accessKeyID == "" {
		accessKeyID = configString(cfg, "access_key_id")
	}
	secretAccessKey := strings.TrimSpace(secrets["secret_access_key"])
	if secretAccessKey == "" {
		secretAccessKey = strings.TrimSpace(secrets["secret_key"])
	}
	sessionToken := strings.TrimSpace(secrets["session_token"])
	if (accessKeyID != "" && secretAccessKey == "") || (accessKeyID == "" && secretAccessKey != "") {
		return nil, fmt.Errorf("%w: s3 requires both access_key_id and secret_access_key when using static credentials", ErrInvalidInput)
	}

	return &s3ResolvedConfig{
		endpoint:        strings.TrimRight(parsedURL.String(), "/"),
		region:          region,
		bucket:          bucket,
		prefix:          prefix,
		usePathStyle:    usePathStyle,
		accessKeyID:     accessKeyID,
		secretAccessKey: secretAccessKey,
		sessionToken:    sessionToken,
	}, nil
}

func (d *S3Driver) newClient(rc *s3ResolvedConfig) *s3.Client {
	var credsProvider aws.CredentialsProvider = aws.AnonymousCredentials{}
	if rc.accessKeyID != "" && rc.secretAccessKey != "" {
		credsProvider = credentials.NewStaticCredentialsProvider(rc.accessKeyID, rc.secretAccessKey, rc.sessionToken)
	}
	httpClient := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	return s3.New(s3.Options{
		Region:                     rc.region,
		BaseEndpoint:               aws.String(rc.endpoint),
		UsePathStyle:               rc.usePathStyle,
		Credentials:                credsProvider,
		HTTPClient:                 httpClient,
		RetryMaxAttempts:           1,
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	})
}

func (d *S3Driver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	table := strings.TrimSpace(req.SourceTable)
	if table == "" {
		table = src.SourceTable
	}
	rc, err := validateS3SourceConfig(src.Config, secrets, table, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	maxKeys := req.BatchSize
	if maxKeys <= 0 || maxKeys > maxS3ListBatchSize {
		maxKeys = maxS3ListBatchSize
	}

	var (
		sinceWatermark string
		runningMaxMod  string
		contToken      string
	)
	if req.Cursor != nil {
		if rawOpaque := strings.TrimSpace(req.Cursor.OpaqueToken); rawOpaque != "" {
			var oc s3OpaqueCursor
			if json.Unmarshal([]byte(rawOpaque), &oc) == nil {
				contToken = strings.TrimSpace(oc.Token)
				sinceWatermark = strings.TrimSpace(oc.Since)
				runningMaxMod = strings.TrimSpace(oc.MaxMod)
			} else {
				contToken = rawOpaque
			}
		}
		if req.SyncMode == extsdk.SyncModeIncrementalCursor && sinceWatermark == "" {
			sinceWatermark = strings.TrimSpace(req.Cursor.Value)
		}
		if runningMaxMod == "" {
			runningMaxMod = sinceWatermark
		}
	}

	input := &s3.ListObjectsV2Input{
		Bucket:  aws.String(rc.bucket),
		MaxKeys: aws.Int32(int32(maxKeys)),
	}
	if rc.prefix != "" {
		input.Prefix = aws.String(rc.prefix)
	}
	if contToken != "" {
		input.ContinuationToken = aws.String(contToken)
	}

	client := d.newClient(rc)
	out, err := client.ListObjectsV2(ctx, input)
	if err != nil {
		return nil, mapS3DriverError("s3 sync", rc.bucket, err, secrets)
	}

	now := time.Now().UTC()
	sourceSystem := "s3:" + src.Slug
	cursorCol := strings.TrimSpace(src.CursorColumn)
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
		rel := strings.TrimPrefix(key, rc.prefix)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" && isDir {
			continue
		}

		var modStr string
		if obj.LastModified != nil {
			modStr = formatConnectorTimestamp(*obj.LastModified)
		}
		if req.SyncMode == extsdk.SyncModeIncrementalCursor && sinceWatermark != "" && modStr != "" && compareConnectorTimestamps(modStr, sinceWatermark) <= 0 {
			continue
		}
		if modStr != "" && (runningMaxMod == "" || compareConnectorTimestamps(modStr, runningMaxMod) > 0) {
			runningMaxMod = modStr
		}

		etag := cleanObjectETag(aws.ToString(obj.ETag))
		payload := map[string]any{
			"key":           key,
			"rel_path":      strings.TrimSuffix(rel, "/"),
			"bucket":        rc.bucket,
			"size_bytes":    aws.ToInt64(obj.Size),
			"etag":          etag,
			"is_dir":        isDir,
			"storage_class": string(obj.StorageClass),
			"last_modified": modStr,
			"uri":           fmt.Sprintf("s3://%s/%s", rc.bucket, key),
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: key,
			Data:     payload,
			Deleted:  false,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    table,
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
		rawOpaque, _ := json.Marshal(s3OpaqueCursor{
			Token:  nextToken,
			Since:  sinceWatermark,
			MaxMod: runningMaxMod,
		})
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorCol,
			Value:       sinceWatermark,
			OpaqueToken: string(rawOpaque),
			UpdatedAt:   now,
		}
	} else if runningMaxMod != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     runningMaxMod,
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
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}
	rc, err := validateS3SourceConfig(src.Config, secrets, src.SourceTable, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	rawKey := firstPayloadString(req.Payload, "key", "path", "rel_path")
	objKey, err := resolveSafeObjectKey(rc.prefix, rawKey)
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: err}
	}

	client := d.newClient(rc)
	op := strings.ToLower(strings.TrimSpace(req.Operation))

	switch op {
	case "put_object", "upload_object", "write_object", "upsert_object":
		body, err := decodeWritebackObjectBytes(req.Payload)
		if err != nil {
			return nil, &DriverError{Retryable: false, Err: err}
		}
		contentType := firstPayloadString(req.Payload, "content_type", "mime_type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		putIn := &s3.PutObjectInput{
			Bucket:        aws.String(rc.bucket),
			Key:           aws.String(objKey),
			Body:          bytes.NewReader(body),
			ContentLength: aws.Int64(int64(len(body))),
			ContentType:   aws.String(contentType),
		}
		putOut, putErr := client.PutObject(ctx, putIn)
		if putErr != nil {
			mapped := mapS3DriverError("s3 put_object", rc.bucket, putErr, secrets)
			return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   mapped.Error(),
				Retryable: IsRetryableDriverError(mapped),
			}, mapped
		}
		etag := cleanObjectETag(aws.ToString(putOut.ETag))
		extRef := fmt.Sprintf("s3://%s/%s", rc.bucket, objKey)
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: extRef,
			NewETag:     etag,
			Message:     "object written to s3",
			Result: map[string]any{
				"bucket":       rc.bucket,
				"key":          objKey,
				"size_bytes":   len(body),
				"etag":         etag,
				"content_type": contentType,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "delete_object", "remove_object":
		_, delErr := client.DeleteObject(ctx, &s3.DeleteObjectInput{
			Bucket: aws.String(rc.bucket),
			Key:    aws.String(objKey),
		})
		if delErr != nil {
			mapped := mapS3DriverError("s3 delete_object", rc.bucket, delErr, secrets)
			return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   mapped.Error(),
				Retryable: IsRetryableDriverError(mapped),
			}, mapped
		}
		extRef := fmt.Sprintf("s3://%s/%s", rc.bucket, objKey)
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: extRef,
			Message:     "object deleted from s3",
			Result: map[string]any{
				"bucket":  rc.bucket,
				"key":     objKey,
				"deleted": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	default:
		return nil, fmt.Errorf("%w: s3 driver does not support writeback operation %q", ErrWritebackUnsupported, req.Operation)
	}
}

func mapS3DriverError(op, bucket string, err error, secrets map[string]string) error {
	if err == nil {
		return nil
	}
	if netsec.IsSSRFBlocked(err) || errors.Is(err, ErrSSRFBlocked) {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, scrubSecrets(err.Error(), secrets))
	}
	if errors.Is(err, netsec.ErrCrossOriginRedirect) || errors.Is(err, ErrEgressDenied) {
		return fmt.Errorf("%w: %s", ErrEgressDenied, scrubSecrets(err.Error(), secrets))
	}
	var respErr *smithyhttp.ResponseError
	if errors.As(err, &respErr) {
		status := respErr.HTTPStatusCode()
		retryable := status == http.StatusTooManyRequests || status == http.StatusRequestTimeout || status >= 500
		return &DriverError{
			Retryable: retryable,
			Message:   fmt.Sprintf("%s bucket %q returned HTTP %d", op, bucket, status),
			Err:       err,
		}
	}
	return &DriverError{
		Retryable: true,
		Message:   fmt.Sprintf("%s failed: %s", op, scrubSecrets(err.Error(), secrets)),
		Err:       err,
	}
}

func validateS3BucketName(bucket string) error {
	if len(bucket) < 3 || len(bucket) > 63 {
		return fmt.Errorf("%w: invalid s3 bucket name %q (must be 3-63 characters)", ErrInvalidInput, bucket)
	}
	if strings.Contains(bucket, "..") || strings.ContainsAny(bucket, `/\?#@: `) {
		return fmt.Errorf("%w: invalid s3 bucket name %q (forbidden path/URL characters)", ErrInvalidInput, bucket)
	}
	for i := 0; i < len(bucket); i++ {
		if bucket[i] <= 0x20 || bucket[i] >= 0x7f {
			return fmt.Errorf("%w: invalid s3 bucket name %q (contains control/whitespace characters)", ErrInvalidInput, bucket)
		}
	}
	if !reSafeS3BucketName.MatchString(bucket) {
		return fmt.Errorf("%w: invalid s3 bucket name %q", ErrInvalidInput, bucket)
	}
	return nil
}

func resolveSafeObjectKey(prefix, rawKey string) (string, error) {
	cleaned, err := normalizeSafeRelativePath(rawKey)
	if err != nil {
		return "", err
	}
	if prefix != "" && !strings.HasPrefix(cleaned, prefix) {
		return prefix + cleaned, nil
	}
	return cleaned, nil
}

func normalizeSafeRelativePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: object key/path is required", ErrInvalidInput)
	}
	if strings.ContainsRune(trimmed, '\x00') || strings.ContainsRune(trimmed, '\\') {
		return "", fmt.Errorf("%w: invalid object path %q", ErrInvalidInput, raw)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: path traversal '..' is forbidden in %q", ErrInvalidInput, raw)
		}
	}
	cleaned := strings.TrimPrefix(path.Clean("/"+trimmed), "/")
	if cleaned == "" || cleaned == "." {
		return "", fmt.Errorf("%w: invalid object path %q", ErrInvalidInput, raw)
	}
	return cleaned, nil
}

func decodeWritebackObjectBytes(payload map[string]any) ([]byte, error) {
	if payload == nil {
		return []byte{}, nil
	}
	if rawB64, ok := payload["content_base64"].(string); ok && strings.TrimSpace(rawB64) != "" {
		b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rawB64))
		if err != nil {
			return nil, fmt.Errorf("%w: invalid content_base64: %v", ErrInvalidInput, err)
		}
		return b, nil
	}
	if rawText, ok := payload["content"].(string); ok {
		return []byte(rawText), nil
	}
	return []byte{}, nil
}

func firstPayloadString(payload map[string]any, keys ...string) string {
	if payload == nil {
		return ""
	}
	for _, k := range keys {
		if v, ok := payload[k]; ok && v != nil {
			if s, ok := v.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	return ""
}

func cleanObjectETag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	return strings.Trim(s, `"`)
}
