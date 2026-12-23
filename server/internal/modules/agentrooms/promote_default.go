package agentrooms

import "context"

// PromoteMessageToKBDefault promotes a conversation message into the knowledge base using
// this service's configured KBChunkIndexer (or optional RAG driver) so HTTP adapters never
// need direct pgxpool access.
func (s *Service) PromoteMessageToKBDefault(ctx context.Context, convID string, seq int64) (PromoteResult, error) {
	return s.PromoteMessageToKB(ctx, convID, seq, nil)
}
