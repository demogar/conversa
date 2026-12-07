'use client';

import {
  Banner,
  Button,
  Callout,
  EmptyState,
  Grid,
  Heading,
  PageHeader,
  Panel,
  Radio,
  RadioGroup,
  Skeleton,
  SkeletonGroup,
  useToast,
} from '@demogar/mola-ui';
import { type ChannelType, ROLE_RANK } from '@conversa/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Plus, RotateCcw } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import {
  useChannels,
  useChooseInstagramAccount,
  useConnectChannel,
  useInstagramChoice,
} from '@/lib/api/hooks/channels';
import { useCurrentWorkspace, useInstance, useMe } from '@/lib/api/hooks/session';
import { MetaSetupStatus } from '@/features/admin/meta-setup-status';
import { keys } from '@/lib/api/keys';
import { useErrorMessage } from '@/lib/errors';
import { ChannelCard } from './channel-card';

function InstagramChoicePanel({
  accounts,
  pending,
  onConfirm,
  onCancel,
}: {
  accounts: Array<{ id: string; username: string }>;
  pending: boolean;
  onConfirm: (externalId: string) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('channels');
  const tCommon = useTranslations('common.actions');
  const [pickedAccountId, setPickedAccountId] = useState<string | null>(null);

  return (
    <Panel padding="md" className="flex max-w-reading flex-col gap-4">
      <Heading level={2} visualLevel={4}>
        {t('chooseAccount.title')}
      </Heading>
      <p className="m-0 text-sm text-ink-2">{t('chooseAccount.description')}</p>
      <RadioGroup
        label={t('chooseAccount.label')}
        value={pickedAccountId ?? ''}
        onValueChange={(value) => setPickedAccountId(String(value))}
        disabled={pending}
      >
        {accounts.map((account) => (
          <Radio key={account.id} value={account.id} label={account.username} />
        ))}
      </RadioGroup>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={!pickedAccountId}
          loading={pending}
          onClick={() => pickedAccountId && onConfirm(pickedAccountId)}
        >
          {t('chooseAccount.submit')}
        </Button>
        <Button variant="secondary" disabled={pending} onClick={onCancel}>
          {tCommon('cancel')}
        </Button>
      </div>
    </Panel>
  );
}

/** The `?error=` code the OAuth callback sends back, translated; unknown codes read as a generic failure. */
function useCallbackError(code: string | null): string | null {
  const t = useTranslations('errors');
  if (!code) return null;
  const key = `codes.${code}` as 'codes.INTERNAL';
  return t.has(key) ? t(key) : t('codes.INTERNAL');
}

export function ChannelsScreen({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('channels');
  const tCommon = useTranslations('common.actions');
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const toast = useToast();
  const queryClient = useQueryClient();
  const errorMessage = useErrorMessage();

  const role = useCurrentWorkspace(workspaceId)?.role;
  const instance = useInstance().data;
  const isInstanceAdmin = useMe().data?.user.isInstanceAdmin === true;
  const channels = useChannels(workspaceId);
  const connect = useConnectChannel(workspaceId);
  const choiceId = params.get('choose');
  const instagramChoice = useInstagramChoice(workspaceId, choiceId);
  const chooseInstagram = useChooseInstagramAccount(workspaceId);

  const canManage = role !== undefined && ROLE_RANK[role] >= ROLE_RANK.ADMIN;
  const sandbox = instance?.sandbox ?? false;
  // Until the instance flags load, offer Instagram so the header does not jump.
  const platforms: ChannelType[] = instance
    ? (['INSTAGRAM', 'TIKTOK'] as const).filter((type) =>
        type === 'INSTAGRAM' ? instance.providers.instagram : instance.providers.tiktok,
      )
    : ['INSTAGRAM'];
  const configured = platforms.length > 0;
  const callbackError = useCallbackError(params.get('error'));

  // The OAuth callback lands here with ?connected=<id> once: say so, then drop the query.
  const connectedId = params.get('connected');
  const announced = useRef(false);
  useEffect(() => {
    if (!connectedId || announced.current) return;
    announced.current = true;
    toast.success({ title: t('connected.title'), description: t('connected.description') });
    void queryClient.invalidateQueries({ queryKey: keys.channels(workspaceId) });
    router.replace(pathname);
  }, [connectedId, pathname, queryClient, router, t, toast, workspaceId]);

  const choiceErrorShown = useRef<string | null>(null);
  useEffect(() => {
    if (!choiceId || !instagramChoice.isError || choiceErrorShown.current === choiceId) return;
    choiceErrorShown.current = choiceId;
    toast.danger({ title: t('connectFailed'), description: errorMessage(instagramChoice.error) });
    router.replace(pathname);
  }, [
    choiceId,
    errorMessage,
    instagramChoice.error,
    instagramChoice.isError,
    pathname,
    router,
    t,
    toast,
  ]);

  function finishInstagramConnect() {
    toast.success({ title: t('connected.title'), description: t('connected.description') });
    router.replace(pathname);
  }

  const connectButton =
    canManage && configured ? (
      <div className="flex flex-wrap gap-2">
        {platforms.map((type, index) => (
          <Button
            key={type}
            icon={<Plus />}
            variant={index === 0 ? 'primary' : 'secondary'}
            loading={connect.isPending && connect.variables === type}
            disabled={connect.isPending && connect.variables !== type}
            onClick={() => connect.mutate(type)}
          >
            {t(`connectPlatform.${type}`)}
          </Button>
        ))}
      </div>
    ) : undefined;

  const list = channels.data ?? [];

  return (
    <div className="flex flex-col">
      <PageHeader title={t('title')} description={t('description')} actions={connectButton} />
      <div className="flex flex-col gap-4 p-4 sm:p-6">
        {sandbox ? (
          <Banner tone="info" title={t('sandbox.title')}>
            {t('sandbox.body')}
          </Banner>
        ) : null}

        {callbackError ? (
          <Callout
            tone="danger"
            headingLevel={2}
            title={t('connectFailed')}
            onDismiss={() => router.replace(pathname)}
          >
            {callbackError}
          </Callout>
        ) : null}

        {connect.error ? (
          <Callout tone="danger" headingLevel={2} title={t('connectFailed')}>
            {errorMessage(connect.error)}
          </Callout>
        ) : null}

        {chooseInstagram.error ? (
          <Callout tone="danger" headingLevel={2} title={t('connectFailed')}>
            {errorMessage(chooseInstagram.error)}
          </Callout>
        ) : null}

        {choiceId && instagramChoice.isSuccess ? (
          <InstagramChoicePanel
            key={choiceId}
            accounts={instagramChoice.data.accounts}
            pending={chooseInstagram.isPending}
            onCancel={() => router.replace(pathname)}
            onConfirm={(externalId) =>
              chooseInstagram.mutate(
                { id: choiceId, externalId },
                { onSuccess: () => finishInstagramConnect() },
              )
            }
          />
        ) : null}

        {canManage && !configured ? (
          <Callout tone="warn" headingLevel={2} title={t('notConfigured.title')}>
            {t.rich('notConfigured.body', {
              instagram: () => <code className="literal">docs/instagram.md</code>,
              tiktok: () => <code className="literal">docs/tiktok.md</code>,
            })}
          </Callout>
        ) : null}

        {role === 'MEMBER' ? (
          <Callout tone="info" variant="flat" headingLevel={2} title={t('memberNote.title')}>
            {t('memberNote.body')}
          </Callout>
        ) : null}

        {channels.isPending ? (
          <SkeletonGroup
            loading
            label={t('states.loading')}
            fallback={
              // The page is normally rendered with its channels; this shows only when the browser
              // has to fetch them, and as one card at a channel card's height, since how many is unknown.
              <Grid cols="auto" minItem="20rem">
                <Skeleton className="h-74" />
              </Grid>
            }
          />
        ) : channels.isError ? (
          <EmptyState
            kind="error"
            headingLevel={2}
            title={t('states.loadFailed')}
            description={t('states.loadFailedDescription')}
            actions={
              <Button variant="secondary" icon={<RotateCcw />} onClick={() => channels.refetch()}>
                {tCommon('retry')}
              </Button>
            }
          />
        ) : list.length === 0 ? (
          <EmptyState
            headingLevel={2}
            title={t('empty.title')}
            description={canManage ? t('empty.description') : t('empty.memberDescription')}
            actions={connectButton}
          />
        ) : (
          <Grid cols="auto" minItem="20rem">
            {list.map((channel) => (
              <ChannelCard
                key={channel.id}
                workspaceId={workspaceId}
                channel={channel}
                canManage={canManage}
                sandbox={sandbox}
                isInstanceAdmin={isInstanceAdmin}
              />
            ))}
          </Grid>
        )}

        {canManage && isInstanceAdmin && !sandbox && instance?.providers.instagram ? (
          <Panel padding="md" className="max-w-reading">
            <MetaSetupStatus headingLevel={2} />
          </Panel>
        ) : null}

        {channels.isSuccess && list.length === 0 && canManage && !sandbox ? (
          <section
            aria-labelledby="channel-requirements"
            className="flex max-w-reading flex-col gap-2"
          >
            <Heading level={2} visualLevel={4} id="channel-requirements">
              {t('empty.requirementsTitle')}
            </Heading>
            <ul className="m-0 flex list-disc flex-col gap-1 ps-5 text-sm text-ink-2">
              <li>{t('empty.requirements.professional')}</li>
              <li>{t('empty.requirements.permissions')}</li>
              <li>{t('empty.requirements.admin')}</li>
              {platforms.includes('TIKTOK') ? <li>{t('empty.requirements.tiktok')}</li> : null}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}
