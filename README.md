# Pi Door

Расширения для [pi](https://github.com/earendil-works/pi) и интерфейс для VS Code. Pi Door добавляет ленивую загрузку инструментов и скиллов, ограничения на объём выводов, фоновые команды, субагентов и настройки для отдельных каталогов.

## 1. Установить pi

Понадобятся Node.js 22.19 или новее и Git. Для интерфейса установи VS Code 1.95 или новее.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0
pi --version
pi
```

В pi выполни `/login`, подключи провайдера и выбери модель через `/model`. Отправь короткое сообщение для проверки и закрой pi.

## 2. Установить Pi Door

```sh
pi install git:github.com/egorlepa/pi-door@v0.1.0
pi list
```

`pi install` добавит пакет в `~/.pi/agent/settings.json`.

## 3. Настроить Pi Door

Открой `~/.pi/agent/settings.json` и добавь поля из [примера настроек](examples/settings.json). Сохрани запись `packages`, которую добавил `pi install`. Если `defaultTools` или `extensions` уже есть, дополни существующие списки. Для `defaultTools` со списком инструментов без `+` добавь `tool_search` и `skill` тоже без `+`.

- **Dir scope**. Скопируй [пример `scopes.json`](examples/scopes.json) в `~/.pi/agent/scopes.json` и замени `root` на свою папку проектов. Скоуп применяется к этой папке и её потомкам. Оставь `skills`, `agents` и `mcpFiles` только для тех путей, которые используешь. Относительные пути отсчитываются от `~/.pi/agent/`, `~/` указывает на домашний каталог.
- **Скиллы и шаблоны субагентов**. Положи скиллы в каталоги вида `~/.pi/agent/work/skills/<имя>/SKILL.md`, а шаблоны в файлы вида `~/.pi/agent/work/agents/<имя>.md`. Для всех проектов подходят `~/.pi/agent/skills/` и `~/.pi/agent/agents/`.
- **MCP**. Для серверов скоупа добавь свои записи в `mcpServers` в файле из `mcpFiles`, например `~/.pi/agent/work/mcp.json`. Для общих серверов используй `~/.pi/agent/mcp.json`. [Пустой пример](examples/mcp.json) и [формат MCP в pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md).
- **Системный промпт**. Чтобы использовать промпт Pi Door, скопируй [SYSTEM.md](config/SYSTEM.md) в `~/.pi/agent/SYSTEM.md`. При наличии своего `SYSTEM.md` объедини настройки вручную. Без этого файла pi использует свой стандартный промпт.
- **Автозаголовки**. Скопируй [пример `auto-title.json`](examples/auto-title.json) и [auto-title.md](config/auto-title.md) в `~/.pi/agent/`. Укажи провайдера и модель для отдельного запроса на заголовок. Без `auto-title.json` функция выключена.

Для первого запуска достаточно `settings.json`. После правок перезапусти pi. Если сеанс уже открыт в VS Code, открой новую сессию после перезагрузки окна.

Дополнительно можно подключить веб-поиск и компакцию из исходников того же релиза. Добавь абсолютный путь к нужному `.ts` в `extensions` в личном `settings.json`.

- [`web-search.ts`](extensions/web-search.ts) использует Gemini. Задай `GEMINI_API_KEY` в окружении процесса pi. Опциональные настройки читаются из `~/.pi/agent/web-search.json`, текст подсказки - из [web-search.md](config/web-search.md).
- [`in-session-compaction.ts`](extensions/in-session-compaction.ts) подключает компакцию в текущей сессии. По умолчанию использует встроенный шаблон расширения. Для переопределения скопируй [compaction.md](config/compaction.md) в `~/.pi/agent/`.

## 4. Установить расширение VS Code

Скачай `pi-door-vscode-0.1.0.vsix` со страницы [Releases](https://github.com/egorlepa/pi-door/releases) и выполни из каталога загрузки:

```sh
code --install-extension ./pi-door-vscode-0.1.0.vsix
```

Через интерфейс VS Code это команда `Extensions: Install from VSIX...`. Если VS Code не находит pi, укажи абсолютный путь к исполняемому файлу в настройке `piDoor.piPath`.

## 5. Открыть проект и начать работу

Открой папку проекта в VS Code. Выбери **Pi Door** на боковой панели и нажми **+** для новой сессии. Сессия стартует из открытой папки и использует провайдера и настройки из профиля pi. Для режима в терминале запусти `pi` из той же папки.

## Обновление и откат

1. Открой [Releases](https://github.com/egorlepa/pi-door/releases) и проверь совместимость с установленной версией pi. Сохрани текущий тег, чтобы можно было откатиться. Если релиз требует правок в личных файлах, внеси их вручную по инструкции к нему.
2. Закрой pi и окно VS Code с сессиями Pi Door. В `~/.pi/agent/settings.json` поменяй только тег в записи пакета Pi Door из `packages`. Для записи-объекта поменяй тег в `source`, сохранив фильтры. Выполни `pi update` с полным новым источником и проверь `pi list`. Например, при переходе на `v0.2.0` выполни `pi update git:github.com/egorlepa/pi-door@v0.2.0`.
3. Установи `.vsix` с тем же номером версии через `code --install-extension ./pi-door-vscode-<версия>.vsix --force`. Открой проект и запусти сессию.

Для отката верни старый тег, выполни `pi update` с прежним источником и установи `.vsix` старой версии с `--force`. Если менял локальные настройки под новый релиз, верни соответствующие поля. Файлы, которые ты скопировал в `~/.pi/agent/`, обновляются вручную.

[Как собрать и выпустить новую версию](RELEASING.md).
