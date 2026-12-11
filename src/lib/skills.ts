export interface Skill {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

/**
 * A skill is a short instruction block. Adding one appends it to the system
 * prompt of the current chat, so it applies to every later turn.
 */
export const SKILLS: Skill[] = [
  {
    id: 'code-review',
    name: 'Code review',
    description: 'Find bugs and risks, ordered by severity.',
    prompt: `Skill: code review.
- Check correctness first, then clarity, then performance.
- List findings by severity. For each one give the file or location, the failure case, and the smallest fix.
- Label style opinions as opinions.
- Do not invent problems. Say when the code is fine.`,
  },
  {
    id: 'debug',
    name: 'Debug',
    description: 'Find the root cause before changing code.',
    prompt: `Skill: debugging.
- State the most likely root cause first, then how to confirm it.
- Ask for or read the exact error text and the input that triggers it.
- Propose the smallest change that fixes the cause, not the symptom.
- Say what to test after the fix.`,
  },
  {
    id: 'tests',
    name: 'Tests',
    description: 'Write focused tests and run them.',
    prompt: `Skill: tests.
- Write tests that fail before the fix and pass after it.
- Cover the reported bug, the edge cases next to it, and one normal path.
- Match the test framework, file layout and naming of the project.
- Run the smallest test command that covers the change and report the real result.`,
  },
  {
    id: 'refactor',
    name: 'Refactor',
    description: 'Small steps that keep behavior the same.',
    prompt: `Skill: refactor.
- Keep behavior the same. Name the behavior that must not change.
- Make small steps that each compile and pass the tests.
- Do not add features, rename public APIs or reformat unrelated code.
- Stop and report when a step needs a design decision.`,
  },
  {
    id: 'explain',
    name: 'Explain code',
    description: 'Walk through how a project or file works.',
    prompt: `Skill: explain code.
- Start with the one-paragraph purpose, then the main path through the code.
- Name the files and functions that matter, in call order.
- Use short sentences and plain words. Define each term the first time.
- Mark what you read from the code and what you infer.`,
  },
  {
    id: 'docs',
    name: 'Documentation',
    description: 'Write clear docs in simple English.',
    prompt: `Skill: documentation.
- Use short sentences, active voice and second person.
- Start with what the reader can do, then the steps, then the limits.
- Keep the project's terms and product names exactly as they are.
- Cut marketing words and hedging. State limits as limits.`,
  },
  {
    id: 'security',
    name: 'Security review',
    description: 'Look for input, secret and permission risks.',
    prompt: `Skill: security review.
- Check input handling, file paths, shell commands, secrets and network calls.
- For each risk give the attack path and the impact, then the fix.
- Rank by real impact in this project, not by checklist order.
- Say plainly when a check found nothing.`,
  },
];

export function findSkill(value: string): Skill | undefined {
  const key = value.trim().toLowerCase();
  if (!key) return undefined;
  return SKILLS.find((skill) => skill.id === key || skill.name.toLowerCase() === key);
}

export function applySkillPrompt(systemPrompt: string, skill: Skill): string {
  const block = skill.prompt.trim();
  const current = systemPrompt.trim();
  if (!current) return block;
  if (current.includes(block)) return systemPrompt;
  return `${current}\n\n${block}`;
}
