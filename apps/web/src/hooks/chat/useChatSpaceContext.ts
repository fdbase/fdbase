import { useCallback, useEffect, useState } from 'react';
import { listSkills } from '../../api/client';
import { listKbDocuments, listTables, listTools } from '../../api/endpoints';
import type {
  DocumentSummary,
  SkillSummary,
  TableSummary,
  ToolDescriptor,
} from '../../api/types';
import type { MentionResourceItem } from '../../views/chat/types';

export function useChatSpaceContext(spaceId: string | null | undefined) {
  const [spaceDocs, setSpaceDocs] = useState<DocumentSummary[]>([]);
  const [spaceTables, setSpaceTables] = useState<TableSummary[]>([]);
  const [citedDocs, setCitedDocs] = useState<DocumentSummary[]>([]);
  const [citedResources, setCitedResources] = useState<MentionResourceItem[]>([]);
  const [spaceSkills, setSpaceSkills] = useState<SkillSummary[]>([]);
  const [activeSkill, setActiveSkill] = useState<SkillSummary | null>(null);
  const [availableTools, setAvailableTools] = useState<ToolDescriptor[]>([]);

  // Load registered agent tools once.
  useEffect(() => {
    const controller = new AbortController();
    listTools(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setAvailableTools(list);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[useChatSpaceContext] Failed to load registered tools:', err);
        }
      });
    return () => controller.abort();
  }, []);

  // Load KB documents, Space tables & enabled Space skills for the current conversation's Space.
  useEffect(() => {
    if (!spaceId) {
      setSpaceDocs([]);
      setSpaceTables([]);
      setSpaceSkills([]);
      return;
    }
    const controller = new AbortController();
    listKbDocuments(spaceId, undefined, controller.signal)
      .then((docs) => {
        if (!controller.signal.aborted) setSpaceDocs(docs);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[useChatSpaceContext] Failed to load space KB documents:', err);
          setSpaceDocs([]);
        }
      });
    listTables(spaceId, controller.signal)
      .then((tables) => {
        if (!controller.signal.aborted) setSpaceTables(tables);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[useChatSpaceContext] Failed to load space tables:', err);
          setSpaceTables([]);
        }
      });
    listSkills(spaceId, controller.signal)
      .then((skills) => {
        if (!controller.signal.aborted) setSpaceSkills(skills.filter((s) => s.enabled));
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[useChatSpaceContext] Failed to load space skills:', err);
          setSpaceSkills([]);
        }
      });
    return () => controller.abort();
  }, [spaceId]);

  const removeCitedResource = useCallback((resourceId: string) => {
    setCitedResources((prev) => prev.filter((item) => item.id !== resourceId));
    setCitedDocs((prev) => prev.filter((item) => item.id !== resourceId));
  }, []);

  const resetSpaceSelection = useCallback(() => {
    setCitedDocs([]);
    setCitedResources([]);
    setActiveSkill(null);
  }, []);

  return {
    spaceDocs, spaceTables, spaceSkills, availableTools,
    citedDocs, setCitedDocs, citedResources, setCitedResources,
    activeSkill, setActiveSkill, removeCitedResource,
    resetSpaceSelection,
  };
}
