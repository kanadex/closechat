/*
 * Rule matching and display labels for protected messages. Matching normalizes
 * Unicode and compares code points so fuzzy gaps count characters, not UTF-16 units.
 */
import type { MessageContent, Rule } from '@closechat/plugin-sdk';

export type TextMatcher = (text: string, keyword: string, gap: number) => boolean;

export function matchesText(text: string, keyword: string, gap: number) {
  const needle = Array.from(keyword.normalize('NFKC').toLowerCase());
  const positions = new Map<string, number[]>(), last: number[] = [];
  for (let i = needle.length - 1; i >= 0; i--) {
    const key = needle[i]!;
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key)!.push(i);
  }
  let index = 0;
  for (const letter of text.normalize('NFKC').toLowerCase()) {
    for (const j of positions.get(letter) ?? []) {
      const previous = last[j - 1];
      if (j && (previous === undefined || index - previous > gap + 1)) continue;
      if (j === needle.length - 1) return true;
      last[j] = index;
    }
    index++;
  }
  return false;
}

export function matchesRule(rule: Rule, owner: string, sender: string, conversation: string, text: string, fuzzy: TextMatcher = matchesText): boolean {
  if (rule.conversation && rule.conversation.toLowerCase() !== conversation.toLowerCase()) return false;
  const actor = sender.toLowerCase();
  if (rule.sender !== 'all' && rule.sender !== (owner.toLowerCase() === actor ? 'self' : 'peer')
    && rule.sender.toLowerCase() !== actor) return false;
  return rule.match === 'exact' ? text.includes(rule.keyword) : fuzzy(text, rule.keyword, 2);
}

export function matchesAnyRule(rules: readonly Rule[], owner: string, sender: string, conversation: string, text: string, fuzzy: TextMatcher = matchesText): boolean {
  return Boolean(text) && rules.some(rule => matchesRule(rule, owner, sender, conversation, text, fuzzy));
}

export function revealLabel(content: MessageContent): string {
  return content.text || (content.forward_group ? '聊天记录' : '图片');
}
