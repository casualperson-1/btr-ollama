import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { slashItems, slashMenuQuery, type SlashItem, type SlashScope } from '../lib/slash';

/**
 * State for the "/" menu above a message box.
 *
 * The menu opens while the input is one command word. Enter, Tab and a click
 * pick the highlighted row; Escape closes it until the text changes.
 */
export function useSlashMenu(
  scope: SlashScope,
  value: string,
  onPick: (item: SlashItem) => void,
) {
  const query = slashMenuQuery(value);
  const items = useMemo(
    () => (query === null ? [] : slashItems(scope, query)),
    [scope, query],
  );
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    setCursor(0);
    setDismissed(false);
  }, [query]);

  const open = query !== null && !dismissed && items.length > 0;
  const active = items.length > 0 ? Math.min(cursor, items.length - 1) : -1;

  const pick = (item: SlashItem) => {
    setDismissed(true);
    setCursor(0);
    onPick(item);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (!open) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setCursor((index) => (index + 1) % items.length);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setCursor((index) => (index - 1 + items.length) % items.length);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      pick(items[active]);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(true);
      return true;
    }
    return false;
  };

  return {
    open,
    items,
    active,
    onKeyDown,
    pick,
    hover: (index: number) => setCursor(index),
    dismiss: () => setDismissed(true),
  };
}
