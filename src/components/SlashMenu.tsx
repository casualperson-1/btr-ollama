import { useEffect, useRef } from 'react';
import type { SlashItem } from '../lib/slash';
import { cn } from '../lib/format';

interface Props {
  items: SlashItem[];
  active: number;
  onPick: (item: SlashItem) => void;
  onHover: (index: number) => void;
}

export function SlashMenu({ items, active, onPick, onHover }: Props) {
  const activeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <div className="slash-menu" role="listbox" aria-label="Commands and skills">
      <div className="slash-menu-head">Commands and skills</div>
      {items.map((item, index) => (
        <button
          key={`${item.kind}:${item.id}`}
          type="button"
          role="option"
          aria-selected={index === active}
          ref={index === active ? activeRef : undefined}
          className={cn('slash-item', index === active && 'is-active')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(item)}
          onMouseEnter={() => onHover(index)}
        >
          <span className={cn('slash-kind', item.kind === 'skill' && 'is-skill')}>
            {item.kind === 'skill' ? 'skill' : 'cmd'}
          </span>
          <span className="slash-label">{item.label}</span>
          {item.hint && <span className="slash-hint">{item.hint}</span>}
          <span className="slash-desc">{item.description}</span>
        </button>
      ))}
    </div>
  );
}
