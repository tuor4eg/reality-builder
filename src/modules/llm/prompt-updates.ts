import { initialLlmSettings } from './defaults.ts';
import { previousStandardPrompts } from './prompt-history.ts';
import { profileNames } from './types.ts';
import type { LlmSnapshot } from './types.ts';

export interface PromptDiffSegment { text: string; changed: boolean }

// A linear common-prefix/suffix diff keeps even large custom prompts bounded in memory.
// Compare Unicode code points so highlights do not split surrogate pairs.
export function promptDiff(before: string, after: string) {
  const previous = Array.from(before);
  const next = Array.from(after);
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < previous.length - prefix && suffix < next.length - prefix &&
      previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  const segments = (value: string[]): PromptDiffSegment[] => [
    { text: value.slice(0, prefix).join(''), changed: false },
    { text: value.slice(prefix, value.length - suffix).join(''), changed: true },
    { text: suffix ? value.slice(-suffix).join('') : '', changed: false },
  ];
  return { before: segments(previous), after: segments(next) };
}

export function standardPromptUpdates(snapshot: LlmSnapshot) {
  return {
    revision: snapshot.revision,
    profiles: profileNames.map((name) => {
      const current = snapshot.profiles[name].systemPrompt;
      const standard = initialLlmSettings.profiles[name].systemPrompt;
      const status = current === standard ? 'current' : previousStandardPrompts[name]?.includes(current) ? 'outdated' : 'custom';
      return { name, current, standard, status,
        selected: status === 'outdated', proposed: status === 'custom' ? current : standard,
        diff: promptDiff(current, standard),
      };
    }),
  };
}
