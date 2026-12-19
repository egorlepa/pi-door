import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SkillItem } from "../shared/protocol";
import { findSkillTrigger, insertCompletion, matchSkills } from "./autocomplete";

const optionId = (listId: string, index: number) => `${listId}-${index}`;

interface Suggestion {
  label: string;
  value: string;
  description?: string;
}

export function useComposerAutocomplete(input: string, skills: SkillItem[], blocked: boolean, listId: string) {
  const [position, setPosition] = useState<{ text: string; caret: number } | null>(null);
  const [active, setActive] = useState(0);
  const trigger = !blocked && skills.length > 0 && position?.text === input
    ? findSkillTrigger(input, position.caret)
    : null;
  const query = trigger?.query;
  const options = useMemo(() => query === undefined ? [] : matchSkills(skills, query).map((skill) => ({
    label: `/${skill.name}`,
    value: `/${skill.command}`,
    description: skill.description,
  })), [skills, query]);
  const activeIndex = Math.min(active, options.length - 1);
  const open = options.length > 0;

  const close = () => {
    setPosition(null);
    setActive(0);
  };
  const updatePosition = (el: HTMLTextAreaElement) => {
    const { value, selectionStart, selectionEnd } = el;
    if (selectionStart !== selectionEnd) {
      close();
      return;
    }
    if (position?.text !== value || position.caret !== selectionStart) {
      setPosition({ text: value, caret: selectionStart });
      setActive(0);
    }
  };
  const move = (direction: number) => {
    if (options.length > 0) setActive((activeIndex + direction + options.length) % options.length);
  };
  const select = (index: number) => {
    const option = options[index];
    if (!trigger || !option) return null;
    close();
    return insertCompletion(input, trigger, option.value);
  };

  return {
    open,
    listId: open ? listId : undefined,
    activeId: open && activeIndex >= 0 ? optionId(listId, activeIndex) : undefined,
    options, activeIndex, setActive, close, updatePosition, move, select,
  };
}

export function AutocompletePopup({ listId, options, activeIndex, onActivate, onSelect }: {
  listId: string;
  options: Suggestion[];
  activeIndex: number;
  onActivate: (index: number) => void;
  onSelect: (index: number) => void;
}) {
  const activeRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, options]);

  return (
    <div class="popover-menu composer-autocomplete">
      <div class="autocomplete-list" id={listId} role="listbox" aria-label="Skills">
        {options.map(({ label, value, description }, index) => (
          <div
            key={value}
            id={optionId(listId, index)}
            ref={index === activeIndex ? activeRef : undefined}
            role="option"
            aria-selected={index === activeIndex}
            class={`popover-item ${index === activeIndex ? "autocomplete-active" : ""}`}
            onMouseEnter={() => onActivate(index)}
            onPointerDown={(ev) => {
              if (ev.pointerType === "mouse" && ev.button !== 0) return;
              ev.preventDefault();
              onSelect(index);
            }}
          >
            <span class="popover-label" title={label}>{label}</span>
            {description && <span class="autocomplete-description" title={description}>{description}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
