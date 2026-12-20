/*
 * Declarative client-plugin entries. Each item either opens the plugin's own tool page
 * or runs a declared server command; chat text stays in memory and never enters a URL.
 */
import { Button, MenuItem, MenuList, MenuPopover, MenuTrigger } from '@fluentui/react-components';
import { PuzzlePieceRegular } from '@fluentui/react-icons';
import { AppMenu } from '../surface-motion.tsx';
import { navigate } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { runPluginCommand } from '../secure-projection.ts';
import { setToolDraft, useContribution, type Entry } from './runtime.ts';

type ActionSlot = 'chat.toolbar' | 'message.context' | 'selection.toolbar';

function openTool(id: string, input = '') {
  setToolDraft(id, input);
  navigate('/plugins/' + id + '/page');
}

function entries(slot: ActionSlot) {
  return useContribution(slot).filter(entry => entry.bundle.client?.page && !entry.bundle.client.interactions
    && !entry.bundle.client?.actions?.some(action => action.slot === slot));
}

function actions(slot: ActionSlot) {
  return useContribution(slot).flatMap(entry => (entry.bundle.client?.actions ?? [])
    .filter(action => action.slot === slot).map(action => ({ entry, action })));
}

function useRunAction() {
  const toast = useAppToast();
  return async (entry: Entry, command: string, text: string) => {
    try {
      const output = await runPluginCommand(entry.bundle.id, command, { text });
      toast.success(entry.bundle.name, typeof output === 'string' && output ? output : '已执行');
    } catch (error) {
      toast.error(entry.bundle.name, error);
    }
  };
}

export function ShortcutToolbar() {
  const items = entries('chat.toolbar');
  const commands = actions('chat.toolbar');
  const run = useRunAction();
  if (!items.length && !commands.length) return null;
  return <AppMenu>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" aria-label="插件工具" title="插件工具" icon={<PuzzlePieceRegular />} />
    </MenuTrigger>
    <MenuPopover><MenuList>
      {items.map(entry => <MenuItem key={entry.bundle.id} icon={<PuzzlePieceRegular />}
        onClick={() => openTool(entry.bundle.id)}>{entry.bundle.name}</MenuItem>)}
      {commands.map(({entry, action}) => <MenuItem key={entry.bundle.id + ':' + action.command} icon={<PuzzlePieceRegular />}
        onClick={() => void run(entry, action.command, '')}>{action.label}</MenuItem>)}
    </MenuList></MenuPopover>
  </AppMenu>;
}

export function ShortcutMessageItems({ text }: { text?: string }) {
  const items = entries('message.context');
  const commands = actions('message.context');
  const run = useRunAction();
  if (!items.length && !commands.length) return null;
  return <>{items.map(entry => <MenuItem key={entry.bundle.id} icon={<PuzzlePieceRegular />}
    onClick={() => openTool(entry.bundle.id, text ?? '')}>{entry.bundle.name}</MenuItem>)}
    {commands.map(({entry, action}) => <MenuItem key={entry.bundle.id + ':' + action.command} icon={<PuzzlePieceRegular />}
      onClick={() => void run(entry, action.command, text ?? '')}>{action.label}</MenuItem>)}</>;
}

export function ShortcutSelectionActions({ rows }: { rows: readonly { text: string; status?: string; system?: unknown; is_recalled?: boolean; protected_by?: string }[] }) {
  const items = entries('selection.toolbar');
  const commands = actions('selection.toolbar');
  const run = useRunAction();
  const text = rows
    .filter(row => row.status === 'sent' && !row.system && !row.is_recalled && !row.protected_by && row.text)
    .map(row => row.text).join('\n\n').slice(0, 4096);
  if ((!items.length && !commands.length) || !text) return null;
  return <AppMenu>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" icon={<PuzzlePieceRegular />} aria-label="处理所选消息" title="处理所选消息" />
    </MenuTrigger>
    <MenuPopover><MenuList>
      {items.map(entry => <MenuItem key={entry.bundle.id} icon={<PuzzlePieceRegular />}
        onClick={() => openTool(entry.bundle.id, text)}>{entry.bundle.name}</MenuItem>)}
      {commands.map(({entry, action}) => <MenuItem key={entry.bundle.id + ':' + action.command} icon={<PuzzlePieceRegular />}
        onClick={() => void run(entry, action.command, text)}>{action.label}</MenuItem>)}
    </MenuList></MenuPopover>
  </AppMenu>;
}
