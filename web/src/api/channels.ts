import { requestJSON, unwrapItems } from "../lib/http.ts";
import type {
  ChannelItem,
  ChannelTestResult,
  CreateChannelRequest,
  UpdateChannelRequest,
} from "../types.ts";

export const channelsApi = {
  async listChannels(): Promise<ChannelItem[]> {
    const data = await requestJSON<{ items?: ChannelItem[] } | ChannelItem[]>("/api/v1/channels");
    return unwrapItems(data);
  },

  async createChannel(input: CreateChannelRequest): Promise<ChannelItem> {
    const data = await requestJSON<{ channel?: ChannelItem } & Partial<ChannelItem>>(
      "/api/v1/channels",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.channel ?? data) as ChannelItem;
  },

  async updateChannel(id: string, input: UpdateChannelRequest): Promise<ChannelItem> {
    const data = await requestJSON<{ channel?: ChannelItem } & Partial<ChannelItem>>(
      `/api/v1/channels/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    return (data.channel ?? data) as ChannelItem;
  },

  testChannel(id: string): Promise<ChannelTestResult> {
    return requestJSON<ChannelTestResult>(`/api/v1/channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
    });
  },

  deleteChannel(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/channels/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },
};
