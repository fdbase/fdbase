import type { BotSummary } from '../api/botsTypes';
import type { CommIdentityView, ConversationId } from '../api/types';

export type CommRailTab = 'messages' | 'contacts' | 'topics' | 'needs_you' | 'workflows';
export type CommListTab = 'messages' | 'contacts' | 'topics';

export type UnifiedContactItem =
  | {
      readonly kind: 'supervisor';
      readonly id: 'supervisor';
      readonly displayName: string;
      readonly bio: string;
      readonly conversationId: ConversationId | null;
    }
  | {
      readonly kind: 'bot';
      readonly id: string;
      readonly displayName: string;
      readonly bio: string;
      readonly bot: BotSummary;
      readonly linkedIdentity?: CommIdentityView;
    }
  | {
      readonly kind: 'identity';
      readonly id: string;
      readonly displayName: string;
      readonly bio: string;
      readonly identity: CommIdentityView;
    };
