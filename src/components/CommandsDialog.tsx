import { useEffect } from 'react';
import { slashItems, type SlashItem, type SlashScope } from '../lib/slash';
import { CloseIcon } from './icons';

interface Props {
  open: boolean;
  scope: SlashScope;
  onClose: () => void;
  onPick: (item: SlashItem) => void;
}

export function CommandsDialog({ open, scope, onClose, onPick }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const items = slashItems(scope, '');
  const commands = items.filter((item) => item.kind === 'command');
  const skills = items.filter((item) => item.kind === 'skill');

  const rows = (list: SlashItem[]) => (
    <div className="command-list">
      {list.map((item) => (
        <button
          key={`${item.kind}:${item.id}`}
          type="button"
          className="command-row"
          onClick={() => onPick(item)}
        >
          <span className="command-label">
            {item.label}
            {item.hint && <span className="command-hint"> {item.hint}</span>}
          </span>
          <span className="command-desc">{item.description}</span>
        </button>
      ))}
    </div>
  );

  return (
    <div
      className="overlay"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="dialog command-dialog" role="dialog" aria-modal="true" aria-labelledby="commands-title">
        <div className="dialog-head">
          <div>
            <h2 id="commands-title">Commands and skills</h2>
            <p className="dialog-copy">
              Type / at the start of a message. Use ↑ ↓ and Enter to pick one.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="Close">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="dialog-body">
          <section className="settings-section">
            <h3>Commands</h3>
            {rows(commands)}
          </section>

          {skills.length > 0 && (
            <section className="settings-section">
              <h3>Skills</h3>
              <p className="command-note">
                A skill adds a reusable instruction block to this chat's system prompt. Pick one here
                or type <code>/skill name</code>.
              </p>
              {rows(skills)}
            </section>
          )}
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
