# Door Core Architecture

Единый Rust-демон (`door`), заменяющий `pi` и серверную часть `web/` в `pi-door`.
Фронтенд `ui/` (Preact/TS) сохраняется как статический бандл с обновлением только тонкого клиентского адаптера в `shared/`.

## 1. Цели и жесткие границы

- **Один бинарник, два режима:** `door serve` (HTTP/SSE демон + все сессии в одном процессе) и `door run -p "..."` (headless CLI). TUI не реализуется.
- **Никакой привязки к `pi`:** нет эмуляции `pi --mode rpc`, нет чтения `~/.pi/agent/*`, нет JSONL-сессий. Все форматы и протоколы проектируются с нуля.
- **Чистый промпт-кэш:** неизменяемый стартовый префикс сессии, динамические обновления только в хвост истории (`system_update`), совместимость со stateful-мостами (`agy-cli` через `magpie`) без `drop_live`.
- **Однонодовый старт с готовыми швами под федерацию:** сетевая мультихостовость не пишется до появления практической необходимости, но архитектурные границы закладываются с первого дня (см. раздел 7).

## 2. XDG-раскладка файлов (вне `~/.pi/agent/`)

- **Конфигурация (`~/.config/door/`):**
  - `config.toml` - адрес/порт сервера, путь к бандлу `ui/`, дефолтные модель/thinking, пороги `output-guard` и компакции, настройки `auto-title` и `web-search`.
  - `providers.toml` - описание провайдеров и маршрутизация моделей по wire-протоколам (`anthropic-messages`, `openai-responses`, `openai-completions`), включая локальный шлюз `magpie` (`http://127.0.0.1:3425`) с опциональным live-каталогом `/v1/models`. Секреты задаются через env или команду (`secret-tool lookup ...`), не в открытом виде.
  - `scopes.toml` - корни проектов/скоупов и скоуп-специфичные оверрайды.
  - `mcp.toml` (и `mcp.d/*.toml`) - глобальные MCP-серверы (stdio / Streamable HTTP / OAuth).
  - `SYSTEM.md`, `AGENTS.md`, `compaction.md`, `auto-title.md`, `web-search.md` - системные промпты и локальная статика машины.
  - `skills/`, `agents/`, `hooks/*.lua` - скиллы, шаблоны сабагентов и Lua-хуки (включая `rtk.lua`).
- **Данные (`~/.local/share/door/`):**
  - `door.db` (`0600`, SQLite WAL) - единственное хранилище состояния ноды.
  - `blobs/<ab>/<sha256>` - content-addressed хранилище вложений (картинки) и полных выводов тулов сверх лимита `output-guard`.
- **Рантайм (`$XDG_RUNTIME_DIR/door/`):**
  - `door.sock` - опциональный локальный сокет для `door run`, `door export`, `door mcp login`.

## 3. Структура Cargo Workspace

```text
core/
├── ARCHITECTURE.md
├── Cargo.toml
└── crates/
    ├── door-proto/    # Доменные типы, SessionCommand/SessionEvent, NodePort DTO (+ ts-rs)
    ├── door-store/    # SQLite WAL (rusqlite), DAG entries, FTS5, blobs/
    ├── door-llm/      # 3 адаптера (Anthropic/Responses/Chat) + LlmTransport + ModelCatalog
    ├── door-tools/    # read, bash + встроенные системные тулы
    ├── door-mcp/      # Менеджер поверх rmcp (stdio, Streamable HTTP, OAuth 2.1, deferred)
    ├── door-ext/      # mlua (Lua 5.4 async): хуки, rtk, слэш-команды, скриптовые тулы
    ├── door-runtime/  # NodeRuntime (impl NodePort), SessionActor, ProcessSupervisor, LocalAgentBus
    ├── door-server/   # axum HTTP/SSE поверх Arc<dyn NodePort>, web-push, статика ui/ + SIGHUP
    └── door-cli/      # Бинарник `door`: serve | run | mcp | export
```

Направление зависимостей строго ациклическое:
`door-cli -> door-server, door-runtime -> door-llm, door-store, door-tools, door-mcp, door-ext -> door-proto`.

### Карта готовых библиотек vs собственный код

| Слой | Крейты | Примечание |
| :--- | :--- | :--- |
| Async / HTTP / SSE | `tokio`, `tokio-util`, `axum`, `tower-http` | `CancellationToken` для `abort` и shutdown |
| Хранилище | `rusqlite` (`bundled`), `uuid` (v7), `sha2` | WAL, FTS5, JSONB, без внешнего брокера |
| MCP + OAuth 2.1 | `rmcp` (`client`, `auth`, `transport-streamable-http-client-reqwest`, stdio) | PKCE, RFC 8414/9728/7591, refresh токенов |
| Скриптинг | `mlua` (`lua54`, `async`, `send`) | Изолированный VM на сессию, мгновенный `/reload` |
| Файлы / картинки | `notify`, `ignore`, `image` | Watch, `.gitignore`-поиск, ресайз <= 1568px |
| Git | `tokio::process` поверх системного `git` | Корректная работа с worktree, submodules, конфигами |
| Web Push | `web-push` | VAPID + RFC 8291 (`aes128gcm`) |
| Типы для UI | `ts-rs` | Генерация `shared/` TS-типов из `door-proto` |
| **LLM wire-слой** | `reqwest` + `eventsource-stream` + `serde` (свои адаптеры) | Полный контроль над `cache_control`, thinking-сигнатурами, `system_update` и `agy-cli` без борьбы с чужими обертками |

## 4. Хранилище (`door-store`)

SQLite в режиме `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`.
Выделенный writer-пул/поток + параллельные читатели.

### Основные таблицы

- **`sessions`**:
  - `id TEXT PRIMARY KEY` (UUIDv7)
  - `node_id TEXT NOT NULL DEFAULT 'local'`
  - `parent_session_id TEXT REFERENCES sessions(id)`
  - `parent_node_id TEXT`
  - `cwd TEXT NOT NULL`, `scope_id TEXT`, `title TEXT NOT NULL DEFAULT ''`
  - `lifecycle TEXT NOT NULL DEFAULT 'active'` (`active | archived`), `archive_reason TEXT`
  - `model_provider TEXT NOT NULL`, `model_id TEXT NOT NULL`, `thinking_level TEXT NOT NULL DEFAULT 'off'`
  - `head_entry_id TEXT` (текущий лист активной ветки DAG)
  - `last_seq INTEGER NOT NULL DEFAULT 0`, `last_seen_seq INTEGER NOT NULL DEFAULT 0`
  - `attention TEXT NOT NULL DEFAULT 'none'` (`none | done | error | dialog`), `attention_at INTEGER`
  - `tokens_in`, `tokens_out`, `tokens_cache_read`, `tokens_cache_write` (`INTEGER`), `cost_usd REAL`
  - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- **`entries`** (append-only DAG истории):
  - `id TEXT PRIMARY KEY` (UUIDv7)
  - `session_id TEXT NOT NULL REFERENCES sessions(id)`
  - `seq INTEGER NOT NULL` (`UNIQUE(session_id, seq)`)
  - `parent_entry_id TEXT REFERENCES entries(id)`
  - `kind TEXT NOT NULL` (`user | assistant | tool_result | system_update | compaction | branch_summary | model_change | custom | harness_event`)
  - `msg_id TEXT` (уникальный per-session при наличии - дедупликация входящих сообщений шины)
  - `payload BLOB NOT NULL` (JSON/JSONB)
  - `created_at INTEGER NOT NULL`
- **`entries_fts`**: `FTS5`-индекс по извлеченному тексту сообщений для мгновенного поиска по всем сессиям.
- **`blobs`**: `sha256 TEXT PRIMARY KEY`, `node_id TEXT NOT NULL DEFAULT 'local'`, `mime_type TEXT NOT NULL`, `byte_len INTEGER NOT NULL`, `created_at INTEGER NOT NULL`. Тело файла лежит на диске в `blobs/<ab>/<sha256>`.
- **Служебные таблицы:** `bg_tasks`, `mcp_oauth_tokens`, `push_subscriptions`, `kv_state` (VAPID-ключи, версия схемы).

## 5. Внутреннее устройство подсистем

### 5.1. `SessionActor` и agent loop (`door-runtime`)
- Каждая активная сессия - отдельная Tokio-задача `SessionActor`, единолично владеющая своим состоянием (никаких `Arc<Mutex<Session>>` между SSE и исполнением).
- Вход - `mpsc::Sender<SessionCommand>` (`SendPrompt`, `Steer`, `FollowUp`, `Abort`, `Compact`, `SetModel`, `SetThinking`, `Reload`, `DeliverAgentMessage`, `DeliverBgEvent`, `RespondDialog`, `Archive`).
- Выход - `broadcast::Sender<SessionEvent>` с монотонным `seq`. При подключении UI запрашивает `snapshot(from_seq)` и продолжает читать поток с `last_seq + 1` без пропусков и гонок.
- Неактивные сессии выгружаются из памяти по таймауту (eviction) и прозрачно поднимаются из `door.db` при новом `SessionCommand` или `agent_send`.
- **Компиляция контекста:** обход DAG от `head_entry_id` к корню до последней точки `compaction` (старые `system_update` из сохраняемого `kept`-хвоста перед компакцией отфильтровываются). Стартовый префикс (`SYSTEM.md` + шаблон сабагента) фиксируется verbatim в `sessions.system_prompt` (обновляется только после компакции), а загруженные через `tool_search` имена сохраняются в `sessions.loaded_deferred_json`; контекст проекта (`AGENTS.override.md > AGENTS.md > CLAUDE.md` + `scope_instructions`, читается при спавне/`/reload`/компакции) и динамические секции (`<deferred_tools>`, `<mcp_servers>`, `<available_skills>`, `<agents>`, `<environment>`) пишутся в `entries` как `kind = 'system_update'` и попадают строго в хвост `messages[]`.
- **Параллельные тулы:** вызовы одного хода выполняются одновременно, `tool_result` каждого сохраняется сразу по готовности. Порядок в хранилище - порядок завершения; `compile_messages` ставит результаты сразу после ассистента в порядке вызовов, а на место потерянных - синтетическую ошибку.
- **Сабагенты и шина (`LocalAgentBus`):** сабагент - такой же `SessionActor` в том же `NodeRuntime` с заполненным `parent_session_id`. Доставка `<subagent_result>` и `agent_send` идет через `AgentBus` в mailbox актора.
- **Фоновые процессы (`ProcessSupervisor`):** единый менеджер `bash` (при переходе в фон) и `monitor` на `tokio::process` + `setsid`/`killpg`. Буферизует доставку уведомлений на время компакции.
- **Встроенные модули ядра** (не плагины): `output-guard` (сброс полного текста в `blobs/`), `in-session-compaction`, `dir-scope`, `environment`, `skill`, `tool-search`, `auto-title` (stateless-вызов вне истории), `web-search`, `session-lifecycle`.

### 5.2. `door-llm` и интеграция с `magpie`
- Трейт `LlmTransport` отделяет HTTP-транспорт (`HttpTransport`) от протокольных адаптеров:
  - `anthropic-messages` (`/v1/messages`, `cache_control`, `thinking`/`redacted_thinking` + signatures, хвостовые `system`-сообщения).
  - `openai-responses` (`/v1/responses`, `reasoning` items, `prompt_cache_key`, tool calls).
  - `openai-completions` (`/v1/chat/completions`, локальные модели `llama-server`).
- Каталог моделей собирается из `providers.toml` и (опционально) живого опроса `GET /v1/models` у настроенного шлюза (например `magpie` на `127.0.0.1:3425`).

### 5.3. `door-mcp`
- Построен на официальном `rmcp` (stdio + Streamable HTTP/SSE + OAuth 2.1).
- **Двухуровневый жизненный цикл:** глобальные MCP из `~/.config/door/mcp*.toml` поднимаются один раз на демон и шарятся между сессиями; проектные `.mcp.json` запускаются per-`cwd` автоматически.
- Полные JSON-схемы MCP-тулов хранятся в реестре и не засоряют промпт; в контекст уходит только список имен в `<deferred_tools>`, загрузка схем - по точным именам через `tool_search`.

### 5.4. `door-ext` (`mlua`)
- Встраиваемый Lua 5.4 (`mlua` с `async` и `send`).
- Хуки загружаются из `~/.config/door/hooks/*.lua` и проектных `<cwd>/.door/hooks/*.lua`, перечитываются по `/reload` без перезапуска демона:
  - `on_session_start(ctx)`
  - `on_before_turn(ctx)` -> дополнительные хвостовые системные секции
  - `on_tool_call(call)` -> `allow | rewrite(args) | block(reason)` (сюда переносится `rtk` и пользовательские гарды)
  - `on_tool_result(result)` -> модификация вывода
  - `register_command(name, fn)` / `register_tool(def, async_fn)`
- Отдельный `Lua` state на сессию (из предскомпилированного байткода), жесткий таймаут на вызов хука, перехват ошибок без падения сессии.

### 5.5. `door-server` и протокол v2 с `ui/`
- Чистый HTTP/SSE API (без `rpc_event`):
  - Сессии: `GET/POST /api/sessions`, `GET /api/sessions/:id/snapshot`, `GET /api/sessions/:id/events` (SSE `SessionEvent` с `seq`), `POST /api/sessions/:id/action`, `POST /api/sessions/:id/seen|archive|reopen`, read-only просмотр сабагентов по их собственному `session_id`.
  - Воркспейс: `/api/files/{tree,search,content,raw,watch}`, `/api/git/{status,diff}`, `/api/folders`, `/api/scopes`, `/api/models`, `/api/blobs/:sha256`.
  - Push: `/api/push/{vapid-key,subscribe,unsubscribe}`.
  - Статика `ui/` с перечитыванием ассетов по `SIGHUP` без разрыва активных сессий.
- На стороне фронтенда обновляется только тонкий адаптер протокола (`shared/protocol.ts`, `shared/session-state.ts`, `ui/session-client.ts`); Preact-компоненты `ui/*.tsx` не переписываются.

## 6. Федерация нод (реализовано поверх HTTP/SSE и 6 швов)

Федерация работает без отдельного транспортного протокола и без нового крейта - через прямой HTTP/SSE (`door-server/src/federation.rs`) между хабом и нодами (поверх LAN/VPN) с общим per-peer Bearer-токеном:
- Каждая нода владеет своей SQLite `door.db` и `blobs/` (единый писатель, автономная работа и независимый `door restart` с чекпоинтом).
- Хаб держит фоновый SSE (`/api/sessions/events`) к пирам по `urls` (failover LAN/VPN), кэширует последние `SessionSummary` в `peer_sessions_cache`, склеивает каталог и кросс-нодовых сабагентов для UI и `PushService`, проксирует `/api/sessions/*`, `/api/files/*`, `/api/git/*`, `/api/folders`, `/api/scopes`, `/api/models`, `/api/system/restart?node=...` и кэширует `blobs/` (read-through с проверкой SHA-256).
- Кросс-нодовые `agent_spawn`/`agent_send`/`agent_list`/`agent_stop` и возврат результатов идут через `FederatedAgentBus` (`/api/fed/*` на хабе и `/api/internal/*` на нодах) с проверкой `allow_spawn_from` и таблицей `fed_outbox` + дедупликацией по `idx_entries_msg_id`.
- В standalone-режиме (без `[federation]`) фоновые задачи, `<nodes>` в `SystemUpdate` и элементы выбора ноды в UI полностью отключены.

Исходные 6 швов, на которых это построено:

1. **`NodePort` на границе `door-server <-> door-runtime`:** HTTP-хэндлеры работают строго через `Arc<dyn NodePort>` (сессии, события, файлы, git, scopes, models, blobs), никогда не обращаясь напрямую к `std::fs`, `git` или `rusqlite`.
2. **Сериализуемые `SessionCommand` / `SessionEvent { seq, ts, payload }`:** все взаимодействия с `SessionActor` готовы к пересылке по сети без рефакторинга.
3. **Глобальные ID и `node_id` в схеме БД:** `SessionId`/`EntryId` = UUIDv7, колонки `node_id` / `parent_node_id` в `sessions` и `blobs` есть с первой миграции.
4. **Трейт `AgentBus` с идемпотентным `msg_id`:** дедупликация входящих сообщений в БД; позже `LocalAgentBus` подменяется на федеративный с transactional outbox и Hub-ACL (`allow_spawn_from`).
5. **Трейт `LlmTransport` в `door-llm`:** позже позволяет добавить `HubProxyTransport`, чтобы удаленные ноды работали без локальных ключей и `magpie`.
6. **Операции ФС/Git живут внутри `NodePort`:** позже позволяют браузить файлы удаленной ноды через тот же `door-server` и `ui/`.

## 7. Вертикальные срезы реализации

1. **Срез 1 - Скелет + `door-store` + `door-llm` + базовые тулы + CLI:**
   - Workspace `core/`, `door-proto`, `door-store` (SQLite WAL + blobs + FTS5), `door-llm` (`anthropic-messages`, `openai-responses`, `openai-completions`), `door-tools` (`read`, `bash`, `edit`, `write`), `door run -p`.
   - Верификация: юнит-тесты стора и парсеров стрима + живой прогон через `magpie` (`agy-cli`, `codex`, `llama-server`), контроль логов `magpie` (0 `drop_live`).
2. **Срез 2 - `door-runtime` и встроенные модули:**
   - `SessionActor`, `steer`/`followUp`, `abort`, `in-session-compaction`, `output-guard`, `dir-scope`, `environment`, `skill`, `auto-title`, `web-search`, `ProcessSupervisor` (`background`/`monitor`), `subagent` + `LocalAgentBus`.
   - Верификация: интеграционные тесты на мок-LLM (abort, compaction, ветки, сабагенты, фоновые процессы).
3. **Срез 3 - `door-mcp`:**
   - `rmcp` (stdio + Streamable HTTP + OAuth 2.1 + `tool_search` + шаринг глобальных серверов).
   - Верификация: живое подключение MCP-серверов, включая OAuth-поток.
4. **Срез 4 - `door-server` + подключение `ui/`:**
   - `axum` поверх `Arc<dyn NodePort>`, все эндпоинты, `web-push`, статика `ui/` + `SIGHUP`, генерация TS-типов и обновление адаптера в `shared/`.
   - Верификация: запуск на отдельном порту с полноценным веб-интерфейсом.
5. **Срез 5 - `door-ext` (`mlua`):**
   - Lua-хуки, `rtk.lua`, `/reload`, таймауты и изоляция ошибок.
