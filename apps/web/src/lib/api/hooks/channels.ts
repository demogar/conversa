import type { ChannelDto, ChannelType, MediaDto, SimulateEventInput } from '@conversa/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ApiGet } from '../client';
import { keys } from '../keys';

/** The workspace's connected accounts, from Conversa's own records (no call to the platform). */
export const channelsQuery = (workspaceId: string, get: ApiGet = api.get) =>
  queryOptions({
    queryKey: keys.channels(workspaceId),
    queryFn: ({ signal }) => get<ChannelDto[]>(`/workspaces/${workspaceId}/channels`, signal),
  });

export function useChannels(workspaceId: string) {
  return useQuery(channelsQuery(workspaceId));
}

type InstagramChoiceDto = { accounts: Array<{ id: string; username: string }> };

/** Accounts Meta returned for a pending Unified login; the admin picks one on the channels page. */
export function useInstagramChoice(workspaceId: string, choiceId: string | null) {
  return useQuery({
    queryKey: [...keys.channels(workspaceId), 'instagram-choice', choiceId] as const,
    queryFn: ({ signal }) =>
      api.get<InstagramChoiceDto>(
        `/workspaces/${workspaceId}/channels/instagram/choice?id=${encodeURIComponent(choiceId!)}`,
        signal,
      ),
    enabled: choiceId !== null && choiceId.length > 0,
  });
}

/** Saves the Instagram account the admin picked after Unified login. */
export function useChooseInstagramAccount(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { id: string; externalId: string }) =>
      api.post<ChannelDto>(`/workspaces/${workspaceId}/channels/instagram/choice`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.channels(workspaceId) }),
  });
}

/** Starts a platform's sign-in; the browser leaves for the platform and comes back to the channels page. */
export function useConnectChannel(workspaceId: string) {
  return useMutation({
    mutationFn: (type: ChannelType) =>
      api.post<{ url: string }>(
        `/workspaces/${workspaceId}/channels/${type.toLowerCase()}/connect`,
      ),
    onSuccess: ({ url }) => window.location.assign(url),
  });
}

export function useDisconnectChannel(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (channelId: string) =>
      api.delete(`/workspaces/${workspaceId}/channels/${channelId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.workspace(workspaceId) }),
  });
}

export function useChannelMedia(workspaceId: string, channelId: string, enabled = true) {
  return useQuery({
    queryKey: keys.media(workspaceId, channelId),
    queryFn: ({ signal }) =>
      api.get<MediaDto[]>(`/workspaces/${workspaceId}/channels/${channelId}/media`, signal),
    enabled,
  });
}

/** Sandbox only: pretends someone commented on a post or sent the account a message. */
export function useSimulateEvent(workspaceId: string, channelId: string) {
  return useMutation({
    mutationFn: (body: SimulateEventInput) =>
      api.post<void>(`/workspaces/${workspaceId}/channels/${channelId}/sandbox/events`, body),
  });
}
