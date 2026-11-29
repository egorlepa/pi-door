import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SkillItem } from "../protocol";
import { findMentionTrigger, findSkillTrigger, formatFileCompletion, insertCompletion, matchSkills } from "./autocomplete";
import { getHostBridge } from "./host";
import { randomClientId } from "./client-id";

const LIST_ID = "composer-suggestions";
const optionId = (index: number) => `${LIST_ID}-${index}`;

interface Suggestion {
  label: string;
  value: string;
  description?: string;
}

export function useComposerAutocomplete(input: string, skills: SkillItem[], blocked: boolean) {
  const [position, setPosition] = useState<{ text: string; caret: number } | null>(null);
  const [active, setActive] = useState(0);
  const [fileResults, setFileResults] = useState<{ query: string; files: string[] } | null>(null);
  const skillTrigger = !blocked && skills.length > 0 && position?.text === input
    ? findSkillTrigger(input, position.caret)
    : null;
  const fileTrigger = !blocked && !skillTrigger && position?.text === input
    ? findMentionTrigger(input, position.caret)
    : null;
  const fileQuery = fileTrigger?.query;
  const skillQuery = skillTrigger?.query;
  const skillOptions = useMemo(() => skillQuery === undefined ? [] : matchSkills(skills, skillQuery).map((skill) => ({
    label: `/${skill.name}`,
    value: `/${skill.command}`,
    description: skill.description,
  })), [skills, skillQuery]);
  const fileOptions = useMemo(() => fileQuery === undefined || fileResults?.query !== fileQuery ? [] : fileResults.files.map((file) => ({
    label: file,
    value: formatFileCompletion(file),
  })), [fileResults, fileQuery]);
  const trigger = skillTrigger ?? fileTrigger;
  const options = skillTrigger ? skillOptions : fileOptions;
  const activeIndex = Math.min(active, options.length - 1);
  const open = !!fileTrigger || skillOptions.length > 0;

  useLayoutEffect(() => {
    if (fileQuery === undefined) return;
    const bridge = getHostBridge();
    const requestId = randomClientId();
    const unsubscribe = bridge.onMessage((msg) => {
      if (msg.type === "file_search_results" && msg.requestId === requestId) {
        setFileResults({ query: fileQuery, files: msg.files });
      }
    });
    const timer = setTimeout(() => bridge.send({ type: "search_files", query: fileQuery, requestId }), 70);
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [fileQuery]);

  const close = () => {
    setPosition(null);
    setFileResults(null);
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
    listId: open ? LIST_ID : undefined,
    activeId: open && activeIndex >= 0 ? optionId(activeIndex) : undefined,
    label: skillTrigger ? "Skills" : "Workspace files",
    status: fileTrigger && options.length === 0
      ? fileResults?.query === fileQuery ? "No matching files" : "Searching files..."
      : undefined,
    options, activeIndex, setActive, close, updatePosition, move, select,
  };
}

export function AutocompletePopup({ options, activeIndex, label, status, onActivate, onSelect }: {
  options: Suggestion[];
  activeIndex: number;
  label: string;
  status?: string;
  onActivate: (index: number) => void;
  onSelect: (index: number) => void;
}) {
  const activeRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, options]);

  return (
    <div class="popover-menu composer-autocomplete">
      <div class="autocomplete-list" id={LIST_ID} role="listbox" aria-label={label}>
        {options.map(({ label, value, description }, index) => (
          <div
            key={value}
            id={optionId(index)}
            ref={index === activeIndex ? activeRef : undefined}
            role="option"
            aria-selected={index === activeIndex}
            class={`popover-item ${index === activeIndex ? "autocomplete-active" : ""}`}
            onMouseEnter={() => onActivate(index)}
            onMouseDown={(ev) => {
              if (ev.button !== 0) return;
              ev.preventDefault();
              onSelect(index);
            }}
          >
            <span class="popover-label" title={label}>{label}</span>
            {description && <span class="autocomplete-description" title={description}>{description}</span>}
          </div>
        ))}
      </div>
      {status && <div class="autocomplete-status" role="status">{status}</div>}
    </div>
  );
}
