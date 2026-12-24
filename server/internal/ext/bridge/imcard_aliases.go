package bridge

import (
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/imcard"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compatibility re-exports for IM card degradation, dialects, adapter capability registry,
// group permission intersection, and webhook HMAC verification extracted to internal/ext/imcard.
// New callers should import github.com/realchendahuang/fdbase/server/internal/ext/imcard directly.

type (
	CardTier              = imcard.CardTier
	CardDialect           = imcard.CardDialect
	CardCapability        = imcard.CardCapability
	InlineButton          = imcard.InlineButton
	RenderedCard          = imcard.RenderedCard
	CardDialectRenderer   = imcard.CardDialectRenderer
	CardDialectRegistry   = imcard.CardDialectRegistry
	AdapterRegistry       = imcard.AdapterRegistry
	SpacePermission       = imcard.SpacePermission
	GroupPermissionResult = imcard.GroupPermissionResult
	SpaceGrant            = imcard.SpaceGrant
	PolicyDecision        = imcard.PolicyDecision
	WebhookVerifierOption = imcard.WebhookVerifierOption
	WebhookVerifier       = imcard.WebhookVerifier
)

const (
	TierNativeCard       = imcard.TierNativeCard
	TierInlineButtons    = imcard.TierInlineButtons
	TierPlaintextCommand = imcard.TierPlaintextCommand

	DialectGeneric = imcard.DialectGeneric
	DialectFeishu  = imcard.DialectFeishu
	DialectWeCom   = imcard.DialectWeCom

	SpacePermNone           = imcard.SpacePermNone
	SpacePermRead           = imcard.SpacePermRead
	SpacePermWrite          = imcard.SpacePermWrite
	SpacePermAdmin          = imcard.SpacePermAdmin
	ScopeKBWriteOwnProvider = imcard.ScopeKBWriteOwnProvider

	HeaderTimestamp     = imcard.HeaderTimestamp
	HeaderSignature     = imcard.HeaderSignature
	HeaderDeliveryID    = imcard.HeaderDeliveryID
	SignaturePrefix     = imcard.SignaturePrefix
	DefaultReplayWindow = imcard.DefaultReplayWindow
	DefaultDedupeTTL    = imcard.DefaultDedupeTTL
)

var (
	ErrNilCard              = imcard.ErrNilCard
	ErrCallbackTokenLength  = imcard.ErrCallbackTokenLength
	ErrEmptySecret          = imcard.ErrEmptySecret
	ErrMissingTimestamp     = imcard.ErrMissingTimestamp
	ErrInvalidTimestamp     = imcard.ErrInvalidTimestamp
	ErrTimestampOutOfWindow = imcard.ErrTimestampOutOfWindow
	ErrMissingSignature     = imcard.ErrMissingSignature
	ErrInvalidSignature     = imcard.ErrInvalidSignature
	ErrDuplicateDelivery    = imcard.ErrDuplicateDelivery
)

func RenderCard(card *extsdk.AbstractCardIR, capability CardCapability) (*RenderedCard, error) {
	return imcard.RenderCard(card, capability)
}

func SignPWALink(secret, rawURL, id string, now time.Time, ttl time.Duration) string {
	return imcard.SignPWALink(secret, rawURL, id, now, ttl)
}

func VerifyPWALink(secret, rawURL string, now time.Time) (string, bool) {
	return imcard.VerifyPWALink(secret, rawURL, now)
}

func ParsePlaintextCommand(text string) (string, string, string, bool) {
	return imcard.ParsePlaintextCommand(text)
}

func NewCardDialectRegistry() *CardDialectRegistry { return imcard.NewCardDialectRegistry() }
func DefaultCardDialectRegistry() *CardDialectRegistry {
	return imcard.DefaultCardDialectRegistry()
}
func RegisterCardDialect(dialect CardDialect, renderer CardDialectRenderer) {
	imcard.RegisterCardDialect(dialect, renderer)
}
func UnregisterCardDialect(dialect CardDialect) { imcard.UnregisterCardDialect(dialect) }

func RegisterAdapterAlias(alias, canonical string) { imcard.RegisterAdapterAlias(alias, canonical) }
func RegisterAdapterCardCapability(adapter string, cap CardCapability) {
	imcard.RegisterAdapterCardCapability(adapter, cap)
}
func UnregisterAdapterCardCapability(adapter string) { imcard.UnregisterAdapterCardCapability(adapter) }
func NormalizeAdapterRouteKey(raw string) string     { return imcard.NormalizeAdapterRouteKey(raw) }
func ResolveAdapterCardCapability(adapter string) (CardCapability, bool) {
	return imcard.ResolveAdapterCardCapability(adapter)
}
func CardCapabilityFromChannelContribution(ch extsdk.ChannelContribution) CardCapability {
	return imcard.CardCapabilityFromChannelContribution(ch)
}

func IntersectGroupPermission(userRole string, userSpacePerm, groupSpacePerm SpacePermission) GroupPermissionResult {
	return imcard.IntersectGroupPermission(userRole, userSpacePerm, groupSpacePerm)
}
func UserRBACScopes(userRole string) []string { return imcard.UserRBACScopes(userRole) }
func EffectiveExtensionScopes(manifestPerms extsdk.Permissions, userRole string, spacePerm SpaceGrant) []string {
	return imcard.EffectiveExtensionScopes(manifestPerms, userRole, spacePerm)
}
func EvaluateExtensionPolicy(extensionSlug string, manifestPerms extsdk.Permissions, userRole string, spacePerm SpaceGrant, requestedScope, targetProvider string) PolicyDecision {
	return imcard.EvaluateExtensionPolicy(extensionSlug, manifestPerms, userRole, spacePerm, requestedScope, targetProvider)
}
func EvaluateManifestPolicy(m *extsdk.Manifest, userRole string, spacePerm SpaceGrant, requestedScope, targetProvider string) PolicyDecision {
	return imcard.EvaluateManifestPolicy(m, userRole, spacePerm, requestedScope, targetProvider)
}
func EvaluateExtensionEgress(manifestPerms extsdk.Permissions, spacePerm SpaceGrant, targetHost string) PolicyDecision {
	return imcard.EvaluateExtensionEgress(manifestPerms, spacePerm, targetHost)
}

func SignWebhook(secret, timestamp string, body []byte) string {
	return imcard.SignWebhook(secret, timestamp, body)
}
func SignWebhookAt(secret string, ts time.Time, body []byte) (string, string) {
	return imcard.SignWebhookAt(secret, ts, body)
}
func WithReplayWindow(d time.Duration) WebhookVerifierOption { return imcard.WithReplayWindow(d) }
func WithDedupeTTL(d time.Duration) WebhookVerifierOption    { return imcard.WithDedupeTTL(d) }
func WithClock(nowFn func() time.Time) WebhookVerifierOption { return imcard.WithClock(nowFn) }
func NewWebhookVerifier(opts ...WebhookVerifierOption) *WebhookVerifier {
	return imcard.NewWebhookVerifier(opts...)
}
func VerifyWebhook(secret, timestampHeader, sigHeader, deliveryID string, body []byte) error {
	return imcard.VerifyWebhook(secret, timestampHeader, sigHeader, deliveryID, body)
}
