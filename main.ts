import { Plugin, Editor, MarkdownView, Notice, TFile, App, Modal, Setting, normalizePath, CachedMetadata, setIcon, MarkdownPostProcessorContext, MarkdownRenderChild, WorkspaceLeaf } from 'obsidian';
import { UniversalTimestampSettingTab } from './settings';
import { Decoration, DecorationSet, EditorView, keymap, PluginValue, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import { RangeSetBuilder, Prec } from '@codemirror/state';
import { TranscriptCache, transcriptBasenamesForAudio } from './transcript';
import { TRANSCRIPT_VIEW_TYPE, TranscriptView } from './transcript-view';

export type TimecodeClickMode = 'audio' | 'transcript' | 'both' | 'dual_buttons';

export interface UniversalTimestampSettings {
	showNotifications: boolean;
	showSeconds: boolean;
	timecodeFormat: string;
	timeOffsetSeconds: number;
	timecodeAdjustmentSeconds: number;
	/** Regex personnalisée pour extraire date/heure depuis le nom de fichier audio. */
	fileNameTimecodeRegex: string;
	/** Au clic sur un timecode, déplacer la lecture dans le lecteur de la note au lieu d'ouvrir un panneau. */
	seekTimecodeInPagePlayer: boolean;
	/** Afficher dans la console les étapes du clic timecode (pour diagnostic). */
	debugTimecodeClick: boolean;
	/** Active l'association et l'ouverture des transcriptions Vibe (JSON). */
	enableTranscriptLinking: boolean;
	/** Comportement au clic sur un timecode lié. */
	timecodeClickMode: TimecodeClickMode;
	/** Surligner la transcription pendant la lecture audio dans la note. */
	syncTranscriptWithPlayback: boolean;
	/** Ouvrir la vue transcription au démarrage de la lecture si elle est fermée. */
	autoOpenTranscriptOnPlayback: boolean;
}

interface PlaceholderMatch {
	raw: string;
	json: string;
	start: number;
	end: number;
	isoTime: string;
}

const DEFAULT_SETTINGS: UniversalTimestampSettings = {
	showNotifications: true,
	showSeconds: true,
	timecodeFormat: '[{time}]',
	timeOffsetSeconds: 0,
	timecodeAdjustmentSeconds: 10,
	fileNameTimecodeRegex: '',
	seekTimecodeInPagePlayer: true,
	debugTimecodeClick: false,
	enableTranscriptLinking: true,
	timecodeClickMode: 'both',
	syncTranscriptWithPlayback: true,
	autoOpenTranscriptOnPlayback: true
};

const TIMECODE_PLACEHOLDER_REGEX = /%%REC\{"time":"([^"]+)"\}%%(\[[^\]]+\]|\([^)]+\)|[^\s]+)/g;
const WIKI_TIMECODE_LINK_REGEX = /\[\[([^\]#]+)#t=(\d+)(?:\|[^\]]*)?\]\]/g;

const AUDIO_EXTENSIONS = new Set([
	'mp3',
	'wav',
	'm4a',
	'ogg',
	'webm',
	'mp4',
	'aac',
	'flac',
	'opus'
]);

class LinkRecordingModal extends Modal {
	private plugin: UniversalTimestampPlugin;
	private onSubmit: (file: TFile, startTime: Date, transcriptFile: TFile | null) => void;
	private audioFiles: TFile[];
	private transcriptFiles: TFile[];
	private selectedFile: TFile | null;
	private selectedTranscript: TFile | null;
	private startTimeInputValue: string;
	private fileLocked: boolean;
	private noneTranscriptValue = '__none__';

	constructor(
		app: App,
		plugin: UniversalTimestampPlugin,
		onSubmit: (file: TFile, startTime: Date, transcriptFile: TFile | null) => void,
		presetFile?: TFile | null,
		fileLocked: boolean = false
	) {
		super(app);
		this.plugin = plugin;
		this.onSubmit = onSubmit;
		this.fileLocked = fileLocked;
		this.audioFiles = plugin.getAudioFiles();
		this.transcriptFiles = plugin.getTranscriptJsonFiles();

		if (presetFile && !this.audioFiles.some((file) => file.path === presetFile.path)) {
			this.audioFiles.unshift(presetFile);
		}

		this.selectedFile = presetFile ?? (this.audioFiles.length > 0 ? this.audioFiles[0] : null);
		this.startTimeInputValue = this.selectedFile ? plugin.getDefaultStartTimeString(this.selectedFile) : '';
		this.selectedTranscript = this.selectedFile
			? plugin.findTranscriptForAudio(this.selectedFile, this.transcriptFiles)
			: null;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('universal-timestamp-modal');

		contentEl.createEl('h2', { text: 'Associer un enregistrement' });

		if (this.audioFiles.length === 0) {
			contentEl.createEl('p', {
				text: 'Aucun fichier audio détecté. Importez un enregistrement puis relancez cette commande.'
			});
			const closeButton = contentEl.createEl('button', { text: 'Fermer', cls: 'mod-cta' });
			closeButton.onclick = () => this.close();
			return;
		}

		let timeInput: import('obsidian').TextComponent;

		if (this.fileLocked && this.selectedFile) {
			// Afficher le fichier en lecture seule si verrouillé
			new Setting(contentEl)
				.setName('Fichier audio')
				.setDesc('Fichier sélectionné depuis le lecteur.')
				.addText((text) => {
					text.setValue(this.selectedFile!.basename);
					text.setDisabled(true);
				});
		} else {
			// Afficher le dropdown pour choisir le fichier
			new Setting(contentEl)
				.setName('Fichier audio')
				.setDesc('Sélectionnez l\'enregistrement à lier.')
				.addDropdown((dropdown) => {
					this.audioFiles.forEach((file) => dropdown.addOption(file.path, file.basename));
					if (this.selectedFile) {
						dropdown.setValue(this.selectedFile.path);
					}
					dropdown.onChange((value) => {
						const file = this.audioFiles.find((f) => f.path === value) ?? null;
						this.selectedFile = file;
						if (file) {
							const suggestion = this.plugin.getDefaultStartTimeString(file);
							if (suggestion) {
								this.startTimeInputValue = suggestion;
								timeInput.setValue(suggestion);
							}
							const match = this.plugin.findTranscriptForAudio(file, this.transcriptFiles);
							if (match) {
								this.selectedTranscript = match;
								transcriptDropdown?.setValue(match.path);
							}
						}
					});
				});
		}

		let transcriptDropdown: import('obsidian').DropdownComponent | undefined;
		if (this.plugin.settings.enableTranscriptLinking && this.transcriptFiles.length > 0) {
			new Setting(contentEl)
				.setName('Transcription (JSON Vibe)')
				.setDesc('Optionnel. Même nom de base que l\'audio si disponible (ex. enregistrement.m4a → enregistrement.json).')
				.addDropdown((dropdown) => {
					transcriptDropdown = dropdown;
					dropdown.addOption(this.noneTranscriptValue, '— Aucune —');
					this.transcriptFiles.forEach((file) => dropdown.addOption(file.path, file.basename));
					if (this.selectedTranscript) {
						dropdown.setValue(this.selectedTranscript.path);
					} else {
						dropdown.setValue(this.noneTranscriptValue);
					}
					dropdown.onChange((value) => {
						if (value === this.noneTranscriptValue) {
							this.selectedTranscript = null;
						} else {
							this.selectedTranscript =
								this.transcriptFiles.find((f) => f.path === value) ?? null;
						}
					});
				});
		}

		new Setting(contentEl)
			.setName('Heure de début')
			.setDesc(
				'Format recommandé : 16:32:23. Le nom du fichier est analysé automatiquement lorsque c\'est possible (ex. …T213943… pour 21:39:43).'
			)
			.addText((text) => {
				timeInput = text;
				text.setPlaceholder('HH:mm:ss');
				if (this.startTimeInputValue) {
					text.setValue(this.startTimeInputValue);
				}
				text.onChange((value) => (this.startTimeInputValue = value));
			});

		const buttonContainer = contentEl.createEl('div', { cls: 'modal-button-container' });

		const confirmButton = buttonContainer.createEl('button', { text: 'Associer', cls: 'mod-cta' });
		confirmButton.onclick = () => {
			if (!this.selectedFile) {
				new Notice('Veuillez sélectionner un fichier audio.');
				return;
			}
			const parsed = this.plugin.parseStartTimeInput(this.startTimeInputValue);
			if (!parsed) {
				new Notice('Heure de début invalide. Utilisez le format HH:mm[:ss].');
				return;
			}
			const transcript =
				this.plugin.settings.enableTranscriptLinking ? this.selectedTranscript : null;
			this.onSubmit(this.selectedFile, parsed, transcript);
			this.close();
		};

		const cancelButton = buttonContainer.createEl('button', { text: 'Annuler' });
		cancelButton.onclick = () => this.close();
	}

	onClose() {
		this.contentEl.empty();
	}
}

class AssociationPromptModal extends Modal {
	private file: TFile;
	private onAssociate: () => void;

	constructor(app: App, file: TFile, onAssociate: () => void) {
		super(app);
		this.file = file;
		this.onAssociate = onAssociate;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: 'Associer les horodatages ?' });
		contentEl.createEl('p', {
			text: `Un lien vers "${this.file.basename}" vient d'être inséré. Souhaitez-vous convertir les horodatages universels de cette note maintenant ?`
		});

		const buttonContainer = contentEl.createEl('div', { cls: 'modal-button-container' });
		const associateButton = buttonContainer.createEl('button', { text: 'Associer', cls: 'mod-cta' });
		associateButton.onclick = () => {
			this.close();
			this.onAssociate();
		};

		const laterButton = buttonContainer.createEl('button', { text: 'Plus tard' });
		laterButton.onclick = () => this.close();
	}

	onClose() {
		this.contentEl.empty();
	}
}

class TimecodeWidget extends MarkdownRenderChild {
	private plugin: UniversalTimestampPlugin;
	private isoTime: string;
	private sourcePath: string;
	private adjustmentSeconds: number;

	constructor(
		containerEl: HTMLElement,
		plugin: UniversalTimestampPlugin,
		isoTime: string,
		sourcePath: string
	) {
		super(containerEl);
		this.plugin = plugin;
		this.isoTime = isoTime;
		this.sourcePath = sourcePath;
		this.adjustmentSeconds = plugin.settings.timecodeAdjustmentSeconds;
	}

	onload() {
		const container = this.containerEl;
		container.empty();
		container.addClass('ut-timecode-widget');

		const timestamp = new Date(this.isoTime);
		if (Number.isNaN(timestamp.getTime())) {
			container.setText('[Invalid timestamp]');
			return;
		}

		const minusBtn = container.createEl('button', {
			cls: 'ut-timecode-btn',
			attr: { 'aria-label': `Retirer ${this.adjustmentSeconds}s` }
		});
		minusBtn.setText(`-${this.adjustmentSeconds}s`);
		minusBtn.addEventListener('click', () => this.adjustTime(-this.adjustmentSeconds));

		const display = container.createEl('span', { cls: 'ut-timecode-display' });
		display.setText(this.plugin.getCompactTimeLabel(timestamp));

		const plusBtn = container.createEl('button', {
			cls: 'ut-timecode-btn',
			attr: { 'aria-label': `Ajouter ${this.adjustmentSeconds}s` }
		});
		plusBtn.setText(`+${this.adjustmentSeconds}s`);
		plusBtn.addEventListener('click', () => this.adjustTime(this.adjustmentSeconds));
	}

	private async adjustTime(deltaSeconds: number) {
		const currentTime = new Date(this.isoTime);
		if (Number.isNaN(currentTime.getTime())) {
			new Notice('Impossible d\'ajuster un horodatage invalide.');
			return;
		}

		const newTime = new Date(currentTime.getTime() + deltaSeconds * 1000);
		const newIsoTime = newTime.toISOString();

		const file = this.plugin.app.vault.getAbstractFileByPath(this.sourcePath);
		if (!(file instanceof TFile)) {
			new Notice('Fichier source introuvable.');
			return;
		}

		const content = await this.plugin.app.vault.read(file);
		const oldPlaceholder = `%%REC{"time":"${this.isoTime}"}%%`;
		const newPlaceholder = `%%REC{"time":"${newIsoTime}"}%%`;

		const oldLabel = this.plugin.buildPlaceholderLabel(currentTime);
		const newLabel = this.plugin.buildPlaceholderLabel(newTime);

		const fullOldPattern = `${oldPlaceholder}${oldLabel}`;
		const fullNewPattern = `${newPlaceholder}${newLabel}`;

		if (content.includes(fullOldPattern)) {
			const newContent = content.replace(fullOldPattern, fullNewPattern);
			await this.plugin.app.vault.modify(file, newContent);
			this.isoTime = newIsoTime;

			const display = this.containerEl.querySelector('.ut-timecode-display');
			if (display) {
				display.setText(this.plugin.getCompactTimeLabel(newTime));
			}

			if (this.plugin.settings.showNotifications) {
				new Notice(`Timecode ajusté : ${newLabel}`);
			}
		} else {
			new Notice('Impossible de trouver le timecode dans le fichier.');
		}
	}
}

class TimecodeWidgetCM extends WidgetType {
	constructor(
		private plugin: UniversalTimestampPlugin,
		private isoTime: string,
		private sourcePath: string
	) {
		super();
	}

	toDOM(): HTMLElement {
		const container = document.createElement('span');
		container.addClass('ut-timecode-widget');

		const timestamp = new Date(this.isoTime);
		if (Number.isNaN(timestamp.getTime())) {
			container.setText('[Invalid timestamp]');
			return container;
		}

		const adjustmentSeconds = this.plugin.settings.timecodeAdjustmentSeconds;

		const minusBtn = container.createEl('button', {
			cls: 'ut-timecode-btn',
			attr: { 'aria-label': `Retirer ${adjustmentSeconds}s` }
		});
		minusBtn.setText(`-${adjustmentSeconds}s`);
		minusBtn.addEventListener('click', () => this.adjustTime(-adjustmentSeconds));

		const display = container.createEl('span', { cls: 'ut-timecode-display' });
		display.setText(this.plugin.getCompactTimeLabel(timestamp));

		const plusBtn = container.createEl('button', {
			cls: 'ut-timecode-btn',
			attr: { 'aria-label': `Ajouter ${adjustmentSeconds}s` }
		});
		plusBtn.setText(`+${adjustmentSeconds}s`);
		plusBtn.addEventListener('click', () => this.adjustTime(adjustmentSeconds));

		return container;
	}

	private async adjustTime(deltaSeconds: number) {
		const currentTime = new Date(this.isoTime);
		if (Number.isNaN(currentTime.getTime())) {
			new Notice('Impossible d\'ajuster un horodatage invalide.');
			return;
		}

		const newTime = new Date(currentTime.getTime() + deltaSeconds * 1000);
		const newIsoTime = newTime.toISOString();

		const file = this.plugin.app.vault.getAbstractFileByPath(this.sourcePath);
		if (!(file instanceof TFile)) {
			new Notice('Fichier source introuvable.');
			return;
		}

		const content = await this.plugin.app.vault.read(file);
		const oldPlaceholder = `%%REC{"time":"${this.isoTime}"}%%`;
		const newPlaceholder = `%%REC{"time":"${newIsoTime}"}%%`;

		const oldLabel = this.plugin.buildPlaceholderLabel(currentTime);
		const newLabel = this.plugin.buildPlaceholderLabel(newTime);

		const fullOldPattern = `${oldPlaceholder}${oldLabel}`;
		const fullNewPattern = `${newPlaceholder}${newLabel}`;

		if (content.includes(fullOldPattern)) {
			const newContent = content.replace(fullOldPattern, fullNewPattern);
			await this.plugin.app.vault.modify(file, newContent);

			if (this.plugin.settings.showNotifications) {
				new Notice(`Timecode ajusté : ${newLabel}`);
			}
		} else {
			new Notice('Impossible de trouver le timecode dans le fichier.');
		}
	}
}

class TimecodeLinkActionsWidgetCM extends WidgetType {
	constructor(
		private plugin: UniversalTimestampPlugin,
		private sourcePath: string,
		private audioPath: string,
		private offsetSeconds: number
	) {
		super();
	}

	toDOM(): HTMLElement {
		const wrap = document.createElement('span');
		wrap.addClass('ut-timecode-wrap', 'ut-timecode-wrap-cm');
		const note = this.plugin.app.vault.getAbstractFileByPath(this.sourcePath);
		if (note instanceof TFile) {
			this.plugin.appendTimecodeActionButtons(wrap, note, {
				path: this.audioPath,
				offsetSeconds: this.offsetSeconds
			});
		}
		return wrap;
	}

	ignoreEvent(): boolean {
		return false;
	}
}

class TimecodeLinkActionsViewPlugin implements PluginValue {
	decorations: DecorationSet;

	constructor(
		view: EditorView,
		private plugin: UniversalTimestampPlugin
	) {
		this.decorations = this.buildDecorations(view);
	}

	update(update: ViewUpdate) {
		if (update.docChanged || update.viewportChanged) {
			this.decorations = this.buildDecorations(update.view);
		}
	}

	destroy() {}

	buildDecorations(view: EditorView): DecorationSet {
		const activeView = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const note = activeView?.file;
		if (!note || !this.plugin.shouldShowTimecodeActionButtons(note)) {
			return Decoration.none;
		}

		const builder = new RangeSetBuilder<Decoration>();
		const sourcePath = note.path;

		for (const { from, to } of view.visibleRanges) {
			const text = view.state.doc.sliceString(from, to);
			let match: RegExpExecArray | null;
			const regex = new RegExp(WIKI_TIMECODE_LINK_REGEX.source, 'g');

			while ((match = regex.exec(text)) !== null) {
				const end = from + match.index + match[0].length;
				if (end > view.state.doc.length) {
					continue;
				}
				const audioPath = match[1].trim();
				const offsetSeconds = parseInt(match[2], 10);
				if (!audioPath || !Number.isFinite(offsetSeconds)) {
					continue;
				}

				builder.add(
					end,
					end,
					Decoration.widget({
						side: 1,
						widget: new TimecodeLinkActionsWidgetCM(
							this.plugin,
							sourcePath,
							audioPath,
							offsetSeconds
						)
					})
				);
			}
		}

		return builder.finish();
	}
}

class TimecodeViewPlugin implements PluginValue {
	decorations: DecorationSet;

	constructor(
		view: EditorView,
		private plugin: UniversalTimestampPlugin
	) {
		this.decorations = this.buildDecorations(view);
	}

	update(update: ViewUpdate) {
		if (update.docChanged || update.viewportChanged) {
			this.decorations = this.buildDecorations(update.view);
		}
	}

	destroy() {}

	buildDecorations(view: EditorView): DecorationSet {
		const builder = new RangeSetBuilder<Decoration>();

		for (const { from, to } of view.visibleRanges) {
			const text = view.state.doc.sliceString(from, to);
			let match: RegExpExecArray | null;
			const regex = new RegExp(TIMECODE_PLACEHOLDER_REGEX.source, 'g');

			while ((match = regex.exec(text)) !== null) {
				const start = from + match.index;
				const end = start + match[0].length;
				
				if (end > view.state.doc.length) {
					continue;
				}
				
				const isoTime = match[1];
				
				const activeView = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
				const sourcePath = activeView?.file?.path || '';

				const widget = Decoration.replace({
					widget: new TimecodeWidgetCM(this.plugin, isoTime, sourcePath),
					inclusive: false
				});

				builder.add(start, end, widget);
			}
		}

		return builder.finish();
	}
}

const createTimecodeViewPlugin = (plugin: UniversalTimestampPlugin) => {
	return ViewPlugin.fromClass(
		class extends TimecodeViewPlugin {
			constructor(view: EditorView) {
				super(view, plugin);
			}
		},
		{
			decorations: (value) => value.decorations
		}
	);
};

const createTimecodeLinkActionsViewPlugin = (plugin: UniversalTimestampPlugin) => {
	return ViewPlugin.fromClass(
		class extends TimecodeLinkActionsViewPlugin {
			constructor(view: EditorView) {
				super(view, plugin);
			}
		},
		{
			decorations: (value) => value.decorations
		}
	);
};

function tryDeleteTimecodePlaceholder(view: EditorView, isBackspace: boolean): boolean {
	const doc = view.state.doc.toString();
	const pos = view.state.selection.main.head;
	const regex = new RegExp(TIMECODE_PLACEHOLDER_REGEX.source, 'g');
	let match: RegExpExecArray | null;
	while ((match = regex.exec(doc)) !== null) {
		const start = match.index;
		const end = match.index + match[0].length;
		if (isBackspace && pos > start && pos <= end) {
			view.dispatch({ changes: { from: start, to: end }, selection: { anchor: start } });
			return true;
		}
		if (!isBackspace && pos >= start && pos < end) {
			view.dispatch({ changes: { from: start, to: end }, selection: { anchor: start } });
			return true;
		}
	}
	return false;
}

function findPlaceholderAtPos(doc: string, pos: number): { start: number; end: number } | null {
	const regex = new RegExp(TIMECODE_PLACEHOLDER_REGEX.source, 'g');
	let match: RegExpExecArray | null;
	while ((match = regex.exec(doc)) !== null) {
		const start = match.index;
		const end = match.index + match[0].length;
		if (pos >= start && pos <= end) {
			return { start, end };
		}
	}
	return null;
}

function moveCursorOverTimecode(view: EditorView, forward: boolean): boolean {
	const doc = view.state.doc.toString();
	const pos = view.state.selection.main.head;
	const placeholder = findPlaceholderAtPos(doc, pos);
	if (!placeholder) {
		return false;
	}
	const { start, end } = placeholder;
	if (forward && pos < end) {
		view.dispatch({ selection: { anchor: end } });
		return true;
	}
	if (!forward && pos > start) {
		view.dispatch({ selection: { anchor: start } });
		return true;
	}
	return false;
}

const timecodeAtomicDeleteKeymap = Prec.high(
	keymap.of([
		{ key: 'Backspace', run: (view) => tryDeleteTimecodePlaceholder(view, true) },
		{ key: 'Delete', run: (view) => tryDeleteTimecodePlaceholder(view, false) },
		{ key: 'ArrowLeft', run: (view) => moveCursorOverTimecode(view, false) },
		{ key: 'ArrowRight', run: (view) => moveCursorOverTimecode(view, true) }
	])
);

export default class UniversalTimestampPlugin extends Plugin {
	settings: UniversalTimestampSettings;
	transcriptCache = new TranscriptCache(this.app);
	lastTranscriptOffset = 0;
	private promptedAssociations = new Set<string>();
	private attachedEditors = new WeakSet<any>();
	private resourcePathCache = new Map<string, TFile>();
	private observedRoots = new WeakSet<Node>();
	private styledRoots = new WeakSet<ShadowRoot>();
	private shadowPatchApplied = false;
	private originalAttachShadow: (typeof Element.prototype.attachShadow) | null = null;
	private modifyTimeout: NodeJS.Timeout | null = null;
	private pluginStartTime: number = Date.now();

	private handleEditorChange = (cm: any, change: any, note: TFile | null) => {
		if (!change || change.origin === 'setValue') return;
		if (!change.text || change.text.length === 0) return;

		const inserted = change.text.join('\n');
		if (!inserted || inserted.length > 300) return;

		const targets = this.extractLinkTargets(inserted, note);
		if (targets.size === 0) return;

		for (const target of targets) {
			this.handlePotentialAudioLink(note, target);
		}
	};

	async onload() {
		await this.loadSettings();
		this.pluginStartTime = Date.now();

		this.addSettingTab(new UniversalTimestampSettingTab(this.app, this));

	this.addCommand({
		id: 'insert-universal-timestamp',
		name: 'Insérer un horodatage universel',
			editorCallback: (editor: Editor) => this.insertTimecode(editor),
			hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 't' }]
		});

		this.addCommand({
		id: 'link-recording-to-timestamps',
		name: 'Associer un fichier audio aux horodatages',
			callback: () => this.openLinkRecordingModal()
		});

		this.registerView(TRANSCRIPT_VIEW_TYPE, (leaf) => new TranscriptView(leaf, this));

		this.addCommand({
			id: 'open-linked-transcript',
			name: 'Ouvrir la transcription liée',
			callback: () => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view?.file) {
					new Notice('Ouvrez une note Markdown avec une transcription liée.');
					return;
				}
				void this.openTranscriptAtOffset(view.file, this.lastTranscriptOffset);
			}
		});

		this.registerMarkdownPostProcessor((element, context) => {
			this.processTimecodeWidgets(element, context);
			this.processTimecodeLinkActions(element, context);
		});

		this.registerEditorExtension([
			createTimecodeViewPlugin(this),
			createTimecodeLinkActionsViewPlugin(this),
			timecodeAtomicDeleteKeymap
		]);

		this.app.workspace.onLayoutReady(() => {
			this.attachEditorHandlers();
			// Cache lazy - ne sera rempli que quand nécessaire
			this.observeMediaPlayers();
			this.scanAndAttachPlaybackSync();
		});
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				this.attachEditorHandlers();
				this.observeMediaPlayers();
				this.scanAndAttachPlaybackSync();
			})
		);

		// Capture sur document pour intercepter le clic avant la navigation Obsidian
		this.registerDomEvent(document, 'click', (e: MouseEvent) => {
			this.handleTimecodeLinkClick(e);
		}, true);

		this.registerEvent(
			this.app.vault.on('create', (file) => {
				if (!(file instanceof TFile) || !this.isAudioFile(file)) {
					return;
				}

				// Ignorer les notifications pendant les 3 premières secondes après le démarrage
				// pour éviter d'afficher des notifications pour les fichiers existants
				const timeSinceStart = Date.now() - this.pluginStartTime;
				const isNewFile = timeSinceStart > 3000;

				if (isNewFile && this.settings.showNotifications) {
					new Notice(
						`Fichier audio importé : ${file.basename}. Utilisez "Associer un fichier audio aux horodatages" pour convertir vos marqueurs.`,
						4000
					);
				}
				this.cacheResourcePathForFile(file);
			})
		);
		this.registerEvent(
			this.app.vault.on('rename', (file) => {
				if (!(file instanceof TFile)) {
					return;
				}
				this.clearResourceCacheForFile(file);
				if (this.isAudioFile(file)) {
					this.cacheResourcePathForFile(file);
				}
			})
		);
		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				if (file instanceof TFile) {
					this.clearResourceCacheForFile(file);
				}
			})
		);
		this.registerEvent(
			this.app.vault.on('modify', (file) => {
				if (!(file instanceof TFile)) {
					return;
				}
				if (file.extension.toLowerCase() === 'json') {
					this.transcriptCache.invalidate(file.path);
				}
				if (!this.isAudioFile(file)) {
					return;
				}
				// Debounce pour éviter les scans trop fréquents
				if (this.modifyTimeout) {
					clearTimeout(this.modifyTimeout);
				}
				this.modifyTimeout = setTimeout(() => {
					this.clearResourceCacheForFile(file);
					this.cacheResourcePathForFile(file);
					this.modifyTimeout = null;
				}, 500);
			})
		);

		// Nettoyer le timeout à la désactivation
		this.register(() => {
			if (this.modifyTimeout) {
				clearTimeout(this.modifyTimeout);
				this.modifyTimeout = null;
			}
		});
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	getAudioFiles(): TFile[] {
		return this.app.vault.getFiles().filter((file) => this.isAudioFile(file));
	}

	isAudioFile(file: TFile): boolean {
		const lower = file.extension.toLowerCase();
		return AUDIO_EXTENSIONS.has(lower);
	}

	insertTimecode(editor: Editor) {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const currentFile = view?.file;

		if (currentFile) {
			const linkedAudio = this.getLinkedAudioFile(currentFile);
			
			if (linkedAudio) {
				const player = this.findPlayerForFile(linkedAudio);
				
				if (player) {
					const offsetSeconds = Math.round(player.currentTime);
					const display = this.formatOffset(offsetSeconds);
					const linkText = this.app.metadataCache.fileToLinktext(linkedAudio, currentFile.path);
					const link = `[[${linkText}#t=${offsetSeconds}|${display}]]`;
					
					editor.replaceSelection(link);
					
					if (this.settings.showNotifications) {
						new Notice(`Timecode inséré depuis le player : ${display}`);
					}
					return;
				}
			}
		}
		const now = new Date();
		const offsetDate = new Date(now.getTime() + this.settings.timeOffsetSeconds * 1000);
		const placeholder = this.buildPlaceholder(offsetDate);
		const fallback = this.buildPlaceholderLabel(offsetDate);

		editor.replaceSelection(`${placeholder}${fallback}`);

		if (this.settings.showNotifications) {
			new Notice(`Horodatage universel inséré : ${fallback}`);
		}
	}

	openLinkRecordingModal(presetFile?: TFile | null, fileLocked: boolean = false) {
		new LinkRecordingModal(
			this.app,
			this,
			(file, startTime, transcriptFile) => {
				void this.linkRecordingToActiveNote(file, startTime, transcriptFile);
			},
			presetFile,
			fileLocked
		).open();
	}

	async linkRecordingToActiveNote(file: TFile, startTime: Date, transcriptFile: TFile | null = null) {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || !view.file) {
			new Notice('Ouvrez une note Markdown pour associer un enregistrement.');
			return;
		}

		const resolvedTranscript =
			transcriptFile ??
			(this.settings.enableTranscriptLinking
				? this.findTranscriptForAudio(file, this.getTranscriptJsonFiles())
				: null);

		await this.app.fileManager.processFrontMatter(view.file, (frontmatter) => {
			frontmatter['audio_file'] = this.app.metadataCache.fileToLinktext(file, view.file!.path);
			frontmatter['audio_start_time'] = this.formatStartTimeForInput(startTime);
			if (resolvedTranscript && this.settings.enableTranscriptLinking) {
				frontmatter['transcript_file'] = this.app.metadataCache.fileToLinktext(
					resolvedTranscript,
					view.file!.path
				);
			} else {
				delete frontmatter['transcript_file'];
			}
		});

		const editor = view.editor;
		const content = editor.getValue();
		const placeholders = this.collectPlaceholders(content);

		if (placeholders.length === 0) {
			new Notice('Aucun horodatage universel détecté dans la note active.');
			return;
		}

		const { replacements, skipped } = this.computeReplacements(
			placeholders,
			content,
			file,
			startTime,
			editor,
			view.file ?? null
		);
		if (replacements.length === 0) {
			new Notice('Aucun horodatage n\'a été associé. Vérifiez l\'heure de début renseignée.');
			return;
		}

		for (let i = replacements.length - 1; i >= 0; i--) {
			const replacement = replacements[i];
			editor.replaceRange(replacement.text, replacement.from, replacement.to);
		}

		if (this.settings.showNotifications) {
			new Notice(`Horodatages liés à ${file.basename} (${replacements.length} remplacement${replacements.length > 1 ? 's' : ''}).`);
			if (skipped > 0) {
				new Notice(`${skipped} horodatage${skipped > 1 ? 's' : ''} ignoré${skipped > 1 ? 's' : ''} (hors plage ou avant l'heure de début).`);
			}
		}
	}

	private collectPlaceholders(content: string): PlaceholderMatch[] {
		const results: PlaceholderMatch[] = [];
		const regex = /%%REC(\{[^%]+\})%%/g;
		let match: RegExpExecArray | null;

		while ((match = regex.exec(content)) !== null) {
			const json = match[1];
			try {
				const data = JSON.parse(json);
				if (!data || typeof data.time !== 'string') {
					continue;
				}
				results.push({
					raw: match[0],
					json,
					start: match.index,
					end: match.index + match[0].length,
					isoTime: data.time
				});
			} catch {
				continue;
			}
		}

		return results;
	}

	private computeReplacements(
		matches: PlaceholderMatch[],
		content: string,
		file: TFile,
		startTime: Date,
		editor: Editor,
		currentNote: TFile | null
	) {
		const replacements: { from: any; to: any; text: string }[] = [];
		let skipped = 0;

		for (const placeholder of matches) {
			const timestamp = new Date(placeholder.isoTime);
			if (Number.isNaN(timestamp.getTime())) {
				skipped++;
				continue;
			}

			const offsetSeconds = this.computeOffsetFromTimeOfDay(timestamp, startTime);
			if (offsetSeconds == null) {
				skipped++;
				continue;
			}

			const display = this.formatOffset(offsetSeconds);
			const linkText = currentNote
				? this.app.metadataCache.fileToLinktext(file, currentNote.path)
				: file.basename;
			const replacement = `[[${linkText}#t=${offsetSeconds}|${display}]]`;

			let replacementEnd = placeholder.end;
			const fallback = this.buildPlaceholderLabel(timestamp);
			const remainder = content.slice(placeholder.end);
			const fallbackPattern = new RegExp(`^\\s*${escapeRegExp(fallback)}`);
			const fallbackMatch = remainder.match(fallbackPattern);
			if (fallbackMatch) {
				replacementEnd += fallbackMatch[0].length;
			}

			const from = editor.offsetToPos(placeholder.start);
			const to = editor.offsetToPos(replacementEnd);

			replacements.push({ from, to, text: replacement });
		}

		return { replacements, skipped };
	}

	/**
	 * Calcule un offset en secondes en ignorant la date.
	 * Si l'heure du timestamp est "avant" l'heure de début, on considère un passage à minuit.
	 */
	private computeOffsetFromTimeOfDay(timestamp: Date, startTime: Date): number | null {
		const timestampSeconds =
			timestamp.getHours() * 3600 + timestamp.getMinutes() * 60 + timestamp.getSeconds();
		const startSeconds =
			startTime.getHours() * 3600 + startTime.getMinutes() * 60 + startTime.getSeconds();

		if (
			!Number.isFinite(timestampSeconds) ||
			!Number.isFinite(startSeconds) ||
			timestampSeconds < 0 ||
			startSeconds < 0
		) {
			return null;
		}

		let offset = timestampSeconds - startSeconds;
		if (offset < 0) {
			offset += 24 * 3600;
		}

		// Par sécurité, ne garde que les valeurs d'une journée max.
		if (offset < 0 || offset >= 24 * 3600) {
			return null;
		}

		return offset;
	}

	private buildPlaceholder(date: Date): string {
		const payload = JSON.stringify({ time: date.toISOString() });
		return `%%REC${payload}%%`;
	}

	buildPlaceholderLabel(date: Date): string {
		const formatted = this.formatAbsoluteTime(date);
		return this.settings.timecodeFormat.replace('{time}', formatted);
	}

	getCompactTimeLabel(date: Date): string {
		const label = this.buildPlaceholderLabel(date);
		return label.replace(/^[\[(]|[)\]]$/g, '');
	}

	private formatAbsoluteTime(date: Date): string {
		const hours = date.getHours().toString().padStart(2, '0');
		const minutes = date.getMinutes().toString().padStart(2, '0');
		if (!this.settings.showSeconds) {
			return `${hours}:${minutes}`;
		}
		const seconds = date.getSeconds().toString().padStart(2, '0');
		return `${hours}:${minutes}:${seconds}`;
	}

	private formatOffset(totalSeconds: number): string {
		const hours = Math.floor(totalSeconds / 3600);
		const minutes = Math.floor((totalSeconds % 3600) / 60);
		const seconds = totalSeconds % 60;

		if (this.settings.showSeconds) {
			if (hours > 0) {
				return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds
					.toString()
					.padStart(2, '0')}`;
			}
			return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
		}

		if (hours > 0) {
			return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
		}

		return `${minutes.toString()}min`;
	}

	getDefaultStartTimeString(file: TFile): string {
		const parsed = this.parseDateFromFileName(file.basename);
		return parsed ? this.formatStartTimeForInput(parsed) : '';
	}

	parseDateFromFileName(baseName: string): Date | null {
		const fromCustomRule = this.parseDateFromFileNameWithCustomRegex(baseName);
		if (fromCustomRule) {
			return fromCustomRule;
		}

		const normalized = baseName.replace(/[_]/g, ' ').replace(/[\.]/g, ':');
		const pattern = /(\d{4})[- ]?(\d{2})[- ]?(\d{2})[ T]?(\d{2}):?(\d{2})(?::(\d{2}))?/;
		const match = normalized.match(pattern);
		if (match) {
			return this.buildDate(match[1], match[2], match[3], match[4], match[5], match[6]);
		}

		// Formats compacts : …T213943… = 21:39:43 ; segment DDMMYY (6 chiffres) si présent après l’heure.
		// Ex. 01-T213943-120426-UE168 → 12/04/2026 21:39:43
		const tCompact = this.parseTTimeAndOptionalDDMMYY(baseName);
		if (tCompact) {
			return tCompact;
		}

		return null;
	}

	/**
	 * Règle personnalisée (groupes nommés) pour parser l'heure de début depuis le nom de fichier.
	 * Groupes supportés :
	 * - Heure : hour, minute, second ou time (HHMMSS) / time_dot (HH.MM.SS)
	 * - Date : year+month+day, ou date (YYYYMMDD), ou ddmmyy (DDMMYY)
	 */
	private parseDateFromFileNameWithCustomRegex(baseName: string): Date | null {
		const rawRule = (this.settings.fileNameTimecodeRegex ?? '').trim();
		if (!rawRule) {
			return null;
		}

		let regex: RegExp;
		try {
			regex = new RegExp(rawRule, 'i');
		} catch {
			return null;
		}

		const match = baseName.match(regex);
		const groups = match?.groups;
		if (!groups) {
			return null;
		}

		const now = new Date();
		let year = now.getFullYear();
		let month = now.getMonth() + 1;
		let day = now.getDate();
		let hour: number | null = null;
		let minute: number | null = null;
		let second = 0;

		if (groups.year && groups.month && groups.day) {
			year = Number(groups.year);
			month = Number(groups.month);
			day = Number(groups.day);
		} else if (groups.date && /^\d{8}$/.test(groups.date)) {
			year = Number(groups.date.slice(0, 4));
			month = Number(groups.date.slice(4, 6));
			day = Number(groups.date.slice(6, 8));
		} else if (groups.ddmmyy && /^\d{6}$/.test(groups.ddmmyy)) {
			day = Number(groups.ddmmyy.slice(0, 2));
			month = Number(groups.ddmmyy.slice(2, 4));
			year = 2000 + Number(groups.ddmmyy.slice(4, 6));
		}

		if (groups.hour && groups.minute) {
			hour = Number(groups.hour);
			minute = Number(groups.minute);
			if (groups.second) {
				second = Number(groups.second);
			}
		} else if (groups.time && /^\d{6}$/.test(groups.time)) {
			hour = Number(groups.time.slice(0, 2));
			minute = Number(groups.time.slice(2, 4));
			second = Number(groups.time.slice(4, 6));
		} else if (groups.time_dot && /^\d{2}\.\d{2}\.\d{2}$/.test(groups.time_dot)) {
			const [h, m, s] = groups.time_dot.split('.');
			hour = Number(h);
			minute = Number(m);
			second = Number(s);
		}

		if (hour == null || minute == null) {
			return null;
		}

		if (
			!Number.isFinite(year) ||
			!Number.isFinite(month) ||
			!Number.isFinite(day) ||
			!Number.isFinite(hour) ||
			!Number.isFinite(minute) ||
			!Number.isFinite(second)
		) {
			return null;
		}

		if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
			return null;
		}

		return this.buildDate(
			String(year).padStart(4, '0'),
			String(month).padStart(2, '0'),
			String(day).padStart(2, '0'),
			String(hour).padStart(2, '0'),
			String(minute).padStart(2, '0'),
			String(second).padStart(2, '0')
		);
	}

	/** T + HHMMSS (6 chiffres), suivi de DDMMYY (jour / mois / année sur 2 chiffres). */
	private parseTTimeAndOptionalDDMMYY(baseName: string): Date | null {
		let hh: string;
		let mm: string;
		let ss: string;
		let dayStr: string;
		let monthStr: string;
		let yyStr: string;

		const spaced = baseName.match(/[Tt](\d{2})(\d{2})(\d{2})[-_. ]?(\d{2})(\d{2})(\d{2})/);
		if (spaced) {
			[, hh, mm, ss, dayStr, monthStr, yyStr] = spaced;
		} else {
			const glued = baseName.match(/[Tt](\d{6})(\d{6})/);
			if (!glued) {
				return null;
			}
			const ts = glued[1];
			const ds = glued[2];
			hh = ts.slice(0, 2);
			mm = ts.slice(2, 4);
			ss = ts.slice(4, 6);
			dayStr = ds.slice(0, 2);
			monthStr = ds.slice(2, 4);
			yyStr = ds.slice(4, 6);
		}

		const h = Number(hh);
		const min = Number(mm);
		const sec = Number(ss);
		const day = Number(dayStr);
		const month = Number(monthStr);
		const yy = Number(yyStr);

		if (h > 23 || min > 59 || sec > 59 || day < 1 || day > 31 || month < 1 || month > 12 || yy > 99) {
			return null;
		}

		const year = 2000 + yy;
		return this.buildDate(
			String(year),
			String(month).padStart(2, '0'),
			String(day).padStart(2, '0'),
			hh,
			mm,
			ss
		);
	}

	parseStartTimeInput(input: string): Date | null {
		if (!input) return null;
		let normalized = input.trim();
		if (!normalized) return null;

		normalized = normalized.replace(/[_T]/g, ' ').replace(/\./g, ':');
		const now = new Date();

		let match = normalized.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
		if (match) {
			return this.buildDate(
				String(now.getFullYear()),
				String(now.getMonth() + 1).padStart(2, '0'),
				String(now.getDate()).padStart(2, '0'),
				match[1],
				match[2],
				match[3] ?? '0'
			);
		}

		// Compatibilité descendante : accepter encore les anciennes valeurs date+heure.
		match = normalized.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
		if (match) {
			return this.buildDate(match[1], match[2], match[3], match[4], match[5], match[6]);
		}

		match = normalized.match(/(\d{4})(\d{2})(\d{2})\s+(\d{2})(\d{2})(\d{2})/);
		if (match) {
			return this.buildDate(match[1], match[2], match[3], match[4], match[5], match[6]);
		}

		match = normalized.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
		if (match) {
			return this.buildDate(match[1], match[2], match[3], match[4], match[5], '0');
		}

		return null;
	}

	private buildDate(year: string, month: string, day: string, hour: string, minute: string, second?: string): Date | null {
		const date = new Date(
			Number(year),
			Number(month) - 1,
			Number(day),
			Number(hour),
			Number(minute),
			second ? Number(second) : 0
		);
		return Number.isNaN(date.getTime()) ? null : date;
	}

	formatStartTimeForInput(date: Date): string {
		const hours = date.getHours().toString().padStart(2, '0');
		const minutes = date.getMinutes().toString().padStart(2, '0');
		const seconds = date.getSeconds().toString().padStart(2, '0');

		return `${hours}:${minutes}:${seconds}`;
	}

	private attachEditorHandlers(view?: MarkdownView | null) {
		const targetView = view ?? this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!targetView) return;

		const editorAny = targetView.editor as any;
		if (!editorAny || typeof editorAny.on !== 'function') return;

		if (this.attachedEditors.has(editorAny)) {
			return;
		}
		this.attachedEditors.add(editorAny);

		const handler = (instance: any, change: any) => {
			this.handleEditorChange(instance, change, targetView.file ?? null);
		};

		editorAny.on('change', handler);
		this.register(() => {
			editorAny.off?.('change', handler);
			this.attachedEditors.delete(editorAny);
		});
	}

	private handlePotentialAudioLink(note: TFile | null, linkTarget: string | null) {
		if (!note || !linkTarget) {
			return;
		}

		const resolved = this.resolveFileFromLink(linkTarget, note);
		if (resolved && this.isAudioFile(resolved)) {
			this.promptAssociationForFile(note, resolved);
		}
	}

	private promptAssociationForFile(note: TFile, file: TFile) {
		const key = `${note.path}::${file.path}`;
		if (this.promptedAssociations.has(key)) {
			return;
		}
		this.promptedAssociations.add(key);
		new AssociationPromptModal(this.app, file, () => {
			this.openLinkRecordingModal(file);
		}).open();
	}


	private resolveFileFromLink(linkTarget: string, source: TFile): TFile | null {
		const cleaned = this.sanitiseLinkPath(linkTarget);
		if (!cleaned) {
			return null;
		}

		const resolved = this.app.metadataCache.getFirstLinkpathDest(cleaned, source.path);
		if (resolved instanceof TFile) {
			return resolved;
		}

		const normalized = this.normalizeRelativePath(cleaned, source);
		if (!normalized) {
			return null;
		}

		const abstract = this.app.vault.getAbstractFileByPath(normalized);
		return abstract instanceof TFile ? abstract : null;
	}

	private normalizeRelativePath(target: string, source: TFile): string | null {
		const cleaned = target.replace(/\\/g, '/');
		if (!cleaned) {
			return null;
		}

		if (cleaned.startsWith('/')) {
			return normalizePath(cleaned);
		}

		const sourceParts = source.path.split('/');
		sourceParts.pop();
		const base = sourceParts.join('/');
		const combined = base ? `${base}/${cleaned}` : cleaned;
		return normalizePath(combined);
	}

	private sanitiseLinkPath(input: string): string {
		return input.split('#')[0]?.trim() ?? '';
	}

	/**
	 * Retourne la MarkdownView dont le conteneur contient l'élément (pour savoir dans quelle note le lien a été cliqué).
	 */
	private getMarkdownViewContaining(el: HTMLElement): MarkdownView | null {
		let found: MarkdownView | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.contentEl?.contains(el)) {
				found = view;
				return false; // arrêter l’itération
			}
			return true;
		});
		return found;
	}

	/**
	 * Extrait le chemin vault (pour getFirstLinkpathDest) depuis un href Obsidian (ex. app://local/dossier/fichier.m4a).
	 */
	private linkPathFromHref(href: string): string {
		let path = href.trim().replace(/\\/g, '/');
		// Obsidian rend souvent les liens en app://local/chemin/relatif/au/vault
		if (path.startsWith('app://local/')) {
			path = path.slice('app://local/'.length);
		} else if (path.startsWith('app://')) {
			const after = path.slice(6);
			const slash = after.indexOf('/');
			path = slash >= 0 ? after.slice(slash + 1) : after;
		}
		// Parfois le chemin commence par le nom du vault ; les chemins internes sont relatifs à la racine
		const vaultName = this.app.vault.getName();
		if (vaultName && path.startsWith(vaultName + '/')) {
			path = path.slice(vaultName.length + 1);
		}
		return path;
	}

	/**
	 * Au clic sur un lien timecode (#t=…), si l'option est activée et que la note contient
	 * le lecteur pour ce fichier audio, on positionne la lecture dans ce lecteur au lieu d'ouvrir un panneau.
	 */
	private handleTimecodeLinkClick(e: MouseEvent): void {
		const dbg = this.settings.debugTimecodeClick;
		if (e.button !== 0) {
			return;
		}

		const target = e.target as HTMLElement;
		if (target?.closest?.('.ut-timecode-action')) {
			return;
		}

		const clickMode = this.getEffectiveTimecodeClickMode();
		if (clickMode === 'dual_buttons') {
			return;
		}

		const wantsAudio =
			this.settings.seekTimecodeInPagePlayer &&
			(clickMode === 'audio' || clickMode === 'both');
		const wantsTranscript =
			this.settings.enableTranscriptLinking &&
			(clickMode === 'transcript' || clickMode === 'both');

		if (!wantsAudio && !wantsTranscript) {
			return;
		}

		const inEditor = target?.closest?.('.cm-editor');
		const inPreview = target?.closest?.('.markdown-preview-view');
		if (dbg && (inEditor || inPreview)) {
			console.log('[Universal Timestamp] Clic dans la note', {
				tag: target?.tagName,
				class: target?.className?.slice?.(0, 80),
				inEditor: !!inEditor,
				inPreview: !!inPreview
			});
		}

		// 1) Lien rendu (preview) : <a> ou élément avec data-href
		let link: HTMLElement | null = target?.closest?.('a[href*="#t="], a[data-href*="#t="]');
		if (!link) {
			link = target?.closest?.('[data-href*="#t="]');
		}
		if (link) {
			const href = this.getHrefFromTimecodeElement(link);
			if (href) {
				void this.handleTimecodeHref(href, link, dbg, e, wantsAudio, wantsTranscript);
			}
			return;
		}

		// 2) Clic dans l’éditeur (Live Preview / source) : récupérer le lien à la position du clic
		if (inEditor) {
			void this.handleTimecodeClickInEditor(e, dbg, wantsAudio, wantsTranscript).then((fromEditor) => {
				if (fromEditor) {
					e.preventDefault();
					e.stopPropagation();
					e.stopImmediatePropagation();
				}
			});
			return;
		}

		if (dbg && inPreview) {
			console.log('[Universal Timestamp] Preview : pas de lien #t= trouvé sur', target?.tagName);
		}
	}

	private async handleTimecodeHref(
		href: string,
		link: HTMLElement,
		dbg: boolean,
		e: MouseEvent,
		wantsAudio: boolean,
		wantsTranscript: boolean
	): Promise<void> {
		const parsed = this.parseTimecodeHref(href);
		if (!parsed) {
			if (dbg) console.log('[Universal Timestamp] Lien timecode invalide', href);
			return;
		}

		const { path, offsetSeconds } = parsed;
		if (dbg) console.log('[Universal Timestamp] Lien timecode détecté', { path, offsetSeconds, href });

		const view = this.getMarkdownViewContaining(link) ?? this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view?.file) {
			return;
		}

		// Bloquer tout de suite la navigation Obsidian vers le fichier audio/JSON
		if (wantsTranscript || wantsAudio) {
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
		}

		let handled = false;
		if (wantsAudio && this.trySeekToTimecode(view, path, offsetSeconds, dbg)) {
			handled = true;
		}
		if (wantsTranscript) {
			const ok = await this.openTranscriptAtOffset(view.file, offsetSeconds, dbg);
			if (ok) {
				handled = true;
			}
		}

		if (dbg && !handled) {
			console.log('[Universal Timestamp] Aucune action timecode exécutée', {
				wantsAudio,
				wantsTranscript
			});
		}
	}

	getHrefFromTimecodeElement(el: HTMLElement): string | null {
		for (const attr of ['data-href', 'href']) {
			const value = el.getAttribute(attr);
			if (value && this.parseTimecodeHref(value)) {
				return value;
			}
		}
		return null;
	}

	private parseTimecodeHref(href: string): { path: string; offsetSeconds: number } | null {
		let decoded = href;
		try {
			decoded = decodeURI(href);
		} catch {
			decoded = href;
		}
		const lower = decoded.toLowerCase();
		if (!lower.includes('#t=')) {
			return null;
		}

		const sharpIndex = decoded.indexOf('#');
		const pathRaw = sharpIndex >= 0 ? decoded.slice(0, sharpIndex).trim() : '';
		const hash = sharpIndex >= 0 ? decoded.slice(sharpIndex + 1).trim() : '';
		const tMatch = hash.match(/^t=(\d+)$/i);
		if (!pathRaw || !tMatch) {
			return null;
		}

		const path = this.linkPathFromHref(pathRaw);
		if (!path) {
			return null;
		}

		const offsetSeconds = parseInt(tMatch[1], 10);
		if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0) {
			return null;
		}

		return { path, offsetSeconds };
	}

	getEffectiveTimecodeClickMode(): TimecodeClickMode {
		if (this.settings.timecodeClickMode === 'dual_buttons') {
			return 'dual_buttons';
		}
		if (!this.settings.enableTranscriptLinking) {
			return 'audio';
		}
		return this.settings.timecodeClickMode;
	}

	/**
	 * Positionne la lecture du lecteur de la note à offsetSeconds. Retourne true si le seek a été fait.
	 */
	private trySeekToTimecode(view: MarkdownView | null, path: string, offsetSeconds: number, dbg: boolean): boolean {
		if (!view?.file) {
			if (dbg) console.log('[Universal Timestamp] Pas de vue Markdown ou fichier');
			return false;
		}
		const resolved = this.resolveFileFromLink(path, view.file);
		if (!resolved || !this.isAudioFile(resolved)) {
			if (dbg) console.log('[Universal Timestamp] Fichier non résolu ou pas audio', path, resolved?.path);
			return false;
		}
		const linkedAudio = this.getLinkedAudioFile(view.file);
		if (linkedAudio?.path !== resolved.path) {
			if (dbg) console.log('[Universal Timestamp] Audio lié à la note différent du lien', linkedAudio?.path, resolved.path);
			return false;
		}
		let player = this.findPlayerForFile(resolved);
		if (!player && view.contentEl) {
			player = this.findPlayerInContainer(view.contentEl, resolved);
		}
		if (!player) {
			if (dbg) console.log('[Universal Timestamp] Aucun lecteur trouvé pour', resolved.path);
			return false;
		}
		player.currentTime = offsetSeconds;
		player.play().catch(() => {});
		if (dbg) console.log('[Universal Timestamp] Lecture positionnée à', offsetSeconds, 's');
		return true;
	}

	/**
	 * Clic dans l’éditeur (Live Preview ou source) : trouve le lien [[...#t=...]] à la position du clic et lance le seek.
	 */
	private async handleTimecodeClickInEditor(
		e: MouseEvent,
		dbg: boolean,
		wantsAudio: boolean,
		wantsTranscript: boolean
	): Promise<boolean> {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view?.file?.extension?.toLowerCase?.()?.endsWith?.('md') || !view.editor) {
			return false;
		}
		const editor = view.editor as {
			cm?: { posAtCoords?: (p: { x: number; y: number }) => { pos: number } | null };
			posAtMouse?: (ev: MouseEvent) => { line: number; ch: number } | null;
			getValue?: () => string;
		};
		let offset: number | null = null;
		const posAtMouse = editor.posAtMouse?.(e);
		if (posAtMouse != null && typeof posAtMouse.line === 'number') {
			const content = view.editor.getValue();
			const lines = content.split('\n');
			for (let i = 0; i < posAtMouse.line && i < lines.length; i++) {
				offset = (offset ?? 0) + lines[i].length + 1;
			}
			offset = (offset ?? 0) + posAtMouse.ch;
		}
		if (offset == null && editor.cm?.posAtCoords) {
			const posResult = editor.cm.posAtCoords({ x: e.clientX, y: e.clientY });
			if (posResult?.pos != null) offset = posResult.pos;
		}
		if (offset == null || offset < 0) {
			if (dbg) console.log('[Universal Timestamp] Éditeur : position non trouvée au clic');
			return false;
		}
		const content = view.editor.getValue();
		// Trouver tous les liens wiki [[path#t=123|label]] ou [[path#t=123]]
		// Lien wiki [[path#t=123|label]] ou [[path#t=123]] — [^\]#] = pas ] ni # ; label optionnel sans ]
		const wikiLinkRegex = /\[\[([^\]#]+)#t=(\d+)(?:\|[^\x5D]*)?\]\]/g;
		let match: RegExpExecArray | null;
		while ((match = wikiLinkRegex.exec(content)) !== null) {
			const start = match.index;
			const end = start + match[0].length;
			if (offset >= start && offset <= end) {
				const fullMatch = match[1].trim(); // "path/to/file.opus#t=123"
				const sharpIdx = fullMatch.indexOf('#');
				const path = sharpIdx >= 0 ? fullMatch.slice(0, sharpIdx).trim() : fullMatch;
				const offsetSeconds = parseInt(match[2], 10);
				if (!path || !Number.isFinite(offsetSeconds) || offsetSeconds < 0) continue;
				if (dbg) console.log('[Universal Timestamp] Éditeur : lien timecode à la position', { path, offsetSeconds });

				if (wantsTranscript || wantsAudio) {
					e.preventDefault();
					e.stopPropagation();
					e.stopImmediatePropagation();
				}

				let handled = false;
				if (wantsAudio && this.trySeekToTimecode(view, path, offsetSeconds, dbg)) {
					handled = true;
				}
				if (wantsTranscript && view.file) {
					const ok = await this.openTranscriptAtOffset(view.file, offsetSeconds, dbg);
					if (ok) {
						handled = true;
					}
				}
				return handled;
			}
		}
		if (dbg) console.log('[Universal Timestamp] Éditeur : pas de lien #t= à la position', offset);
		return false;
	}

	private sanitiseMarkdownLinkTarget(input: string): string {
		let cleaned = input.trim();
		if (cleaned.startsWith('<') && cleaned.endsWith('>')) {
			cleaned = cleaned.slice(1, -1);
		}
		cleaned = cleaned.replace(/^['"]/, '').replace(/['"]$/, '');
		try {
			cleaned = decodeURI(cleaned);
		} catch {
			// ignore decoding errors
		}
		return cleaned;
	}

	private extractLinkTargets(text: string, note: TFile | null): Set<string> {
		const results = new Set<string>();

		const wikiMatches = text.matchAll(/!?\[\[([^\]]+)\]\]/g);
		for (const match of wikiMatches) {
			const target = match[1];
			const [linkTarget] = target.split('|');
			if (linkTarget) {
				results.add(linkTarget);
			}
		}

		const markdownMatches = text.matchAll(/!?\[[^\]]*?\]\(([^)]+)\)/g);
		for (const match of markdownMatches) {
			const rawTarget = match[1];
			const sanitized = this.sanitiseMarkdownLinkTarget(rawTarget);
			if (sanitized) {
				results.add(sanitized);
			}
		}

		if (note) {
			const metadata = this.app.metadataCache.getFileCache(note);
			this.addFrontmatterEmbeddedFiles(metadata, results);
		}

		return results;
	}

	private addFrontmatterEmbeddedFiles(metadata: CachedMetadata | null | undefined, results: Set<string>) {
		if (!metadata?.frontmatter) {
			return;
		}

		const processValue = (value: unknown) => {
			if (typeof value === 'string') {
				results.add(value);
			} else if (Array.isArray(value)) {
				value.forEach(processValue);
			} else if (value && typeof value === 'object') {
				Object.values(value).forEach(processValue);
			}
		};

		Object.values(metadata.frontmatter).forEach(processValue);
	}

	private observeMediaPlayers() {
		if (typeof document === 'undefined' || !document.body) {
			return;
		}

		// Éviter les appels multiples
		if (this.observedRoots.has(document)) {
			return;
		}

		this.patchAttachShadow();
		this.observeRoot(document);
		this.observeExistingShadowHosts();
	}

	private observeRoot(root: Document | ShadowRoot) {
		if (this.observedRoots.has(root)) {
			this.decoratePlayersIn(root);
			return;
		}

		this.observedRoots.add(root);
		this.injectStylesIntoRoot(root);

		const observer = new MutationObserver((mutations) => {
			for (const mutation of mutations) {
				mutation.addedNodes.forEach((node) => {
					if (node instanceof HTMLElement) {
						if (node.matches('[data-media-player]')) {
							this.decorateMediaPlayer(node);
						}

						if (node.shadowRoot) {
							this.observeRoot(node.shadowRoot);
						}

						node.querySelectorAll<HTMLElement>('[data-media-player]').forEach((child) =>
							this.decorateMediaPlayer(child)
						);

						node.querySelectorAll<HTMLElement>('.mx-player-shadow-root').forEach((host) => {
							if (host.shadowRoot) {
								this.observeRoot(host.shadowRoot);
							}
						});

						node.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => {
							this.tryAttachPlaybackSync(media);
						});
					} else if (node instanceof DocumentFragment) {
						node.querySelectorAll<HTMLElement>('[data-media-player]').forEach((child) =>
							this.decorateMediaPlayer(child)
						);

						node.querySelectorAll<HTMLElement>('.mx-player-shadow-root').forEach((host) => {
							if (host.shadowRoot) {
								this.observeRoot(host.shadowRoot);
							}
						});

						node.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => {
							this.tryAttachPlaybackSync(media);
						});
					}
				});
			}
		});

		observer.observe(root, { childList: true, subtree: true });
		this.register(() => observer.disconnect());

		this.decoratePlayersIn(root);
	}

	private observeExistingShadowHosts() {
		document
			.querySelectorAll<HTMLElement>('.mx-player-shadow-root')
			.forEach((host) => host.shadowRoot && this.observeRoot(host.shadowRoot));
	}

	private decoratePlayersIn(root: Document | ShadowRoot) {
		root.querySelectorAll<HTMLElement>('[data-media-player]').forEach((player) => this.decorateMediaPlayer(player));
	}

	private patchAttachShadow() {
		if (this.shadowPatchApplied) {
			return;
		}

		const original = Element.prototype.attachShadow;
		if (!original) {
			return;
		}

		const plugin = this;
		this.originalAttachShadow = original;

		Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit): ShadowRoot {
			const shadow = original.call(this, init);
			plugin.observeRoot(shadow);
			return shadow;
		};

		this.shadowPatchApplied = true;

		this.register(() => {
			if (this.shadowPatchApplied && this.originalAttachShadow) {
				Element.prototype.attachShadow = this.originalAttachShadow;
				this.shadowPatchApplied = false;
				this.originalAttachShadow = null;
			}
		});
	}

	private injectStylesIntoRoot(root: Document | ShadowRoot) {
		if (!(root instanceof ShadowRoot)) {
			return;
		}

		if (this.styledRoots.has(root)) {
			return;
		}

		const style = document.createElement('style');
		style.textContent = `
			:host, :root {
				--ut-associate-button-size: 32px;
			}
			.ut-player-enhanced {
				position: relative;
			}
			.ut-associate-container {
				position: absolute;
				top: 8px;
				right: 8px;
				display: flex;
				pointer-events: auto;
				z-index: 40;
			}
			.ut-associate-button {
				display: inline-flex;
				align-items: center;
				justify-content: center;
				width: var(--ut-associate-button-size);
				height: var(--ut-associate-button-size);
				border-radius: 999px;
				border: none;
				background-color: var(--interactive-accent);
				color: var(--text-on-accent);
				cursor: pointer;
				box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
				transition: transform 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease;
				padding: 0;
			}
			.ut-associate-button:hover {
				transform: translateY(-1px);
				box-shadow: 0 3px 10px rgba(0, 0, 0, 0.2);
				background-color: var(--interactive-accent-hover, var(--interactive-accent));
			}
			.ut-associate-button:focus-visible {
				outline: 2px solid var(--text-on-accent);
				outline-offset: 2px;
			}
			.ut-associate-icon svg {
				width: 16px;
				height: 16px;
			}
		`;

		root.appendChild(style);
		this.styledRoots.add(root);

		this.register(() => {
			style.remove();
		});
	}

	private decorateMediaPlayer(player: HTMLElement) {
		if (!player || player.dataset.utEnhanced === 'true') {
			return;
		}

		const media = player.querySelector('audio, video') as HTMLMediaElement | null;
		if (media) {
			this.tryAttachPlaybackSync(media);
		}

		const computed = window.getComputedStyle(player);
		const adjustPosition = !player.style.position && computed?.position === 'static';
		if (adjustPosition) {
			player.dataset.utPositionAdjusted = 'true';
			player.style.position = 'relative';
		}

		player.dataset.utEnhanced = 'true';
		player.classList.add('ut-player-enhanced');

		const container = document.createElement('div');
		container.classList.add('ut-associate-container');
		container.style.position = 'absolute';
		container.style.top = '8px';
		container.style.left = '8px';
		container.style.display = 'flex';
		container.style.pointerEvents = 'auto';
		container.style.zIndex = '40';

		const button = document.createElement('button');
		button.type = 'button';
		button.classList.add('ut-associate-button');
		button.setAttribute('aria-label', 'Associer les horodatages');
		button.setAttribute('title', 'Associer les horodatages');
		button.style.display = 'inline-flex';
		button.style.alignItems = 'center';
		button.style.justifyContent = 'center';
		button.style.width = '32px';
		button.style.height = '32px';
		button.style.borderRadius = '999px';
		button.style.border = 'none';
		button.style.backgroundColor = 'var(--interactive-accent)';
		button.style.color = 'var(--text-on-accent)';
		button.style.cursor = 'pointer';
		button.style.boxShadow = '0 2px 6px rgba(0, 0, 0, 0.15)';
		button.style.transition = 'transform 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease';
		button.style.padding = '0';
		button.style.pointerEvents = 'auto';

		button.addEventListener('mouseenter', () => {
			button.style.transform = 'translateY(-1px)';
			button.style.boxShadow = '0 3px 10px rgba(0, 0, 0, 0.2)';
		});
		button.addEventListener('mouseleave', () => {
			button.style.transform = '';
			button.style.boxShadow = '0 2px 6px rgba(0, 0, 0, 0.15)';
		});

		const iconSpan = document.createElement('span');
		iconSpan.classList.add('ut-associate-icon');
		iconSpan.style.display = 'flex';
		iconSpan.style.alignItems = 'center';
		iconSpan.style.justifyContent = 'center';
		setIcon(iconSpan, 'link');
		button.appendChild(iconSpan);

		button.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			const file = this.findFileForPlayer(player);
			if (!file) {
				new Notice('Impossible de retrouver le fichier audio lié.');
				return;
			}
			// Verrouiller le fichier quand on clique depuis le bouton du lecteur
			this.openLinkRecordingModal(file, true);
		});

		container.appendChild(button);
		player.appendChild(container);

		this.register(() => {
			if (container.isConnected) {
				container.remove();
			}
			if (player.dataset.utPositionAdjusted === 'true') {
				player.style.position = '';
				delete player.dataset.utPositionAdjusted;
			}
			delete player.dataset.utEnhanced;
		});
	}

	private findFileForPlayer(player: HTMLElement): TFile | null {
		const media = player.querySelector('audio, video') as HTMLMediaElement | null;
		if (!media) {
			return null;
		}

		for (const candidate of this.collectMediaSrcCandidates(media)) {
			const file = this.getFileFromResourcePath(candidate, { allowFullScan: true });
			if (file) {
				return file;
			}
		}

		return null;
	}

	private collectMediaSrcCandidates(media: HTMLMediaElement): string[] {
		const candidates = new Set<string>();
		if (media.currentSrc) {
			candidates.add(media.currentSrc);
		}
		if (media.src) {
			candidates.add(media.src);
		}
		media.querySelectorAll('source').forEach((source) => {
			if (source instanceof HTMLSourceElement && source.src) {
				candidates.add(source.src);
			}
		});
		return Array.from(candidates);
	}

	private resourceUrlsMatch(candidate: string, adapterResource: string): boolean {
		const candidateBase = candidate.split('?')[0] ?? candidate;
		const adapterBase = adapterResource.split('?')[0] ?? adapterResource;
		return candidate === adapterResource || candidateBase === adapterBase;
	}

	private rememberResourcePath(resourcePath: string, file: TFile) {
		const withoutQuery = resourcePath.split('?')[0] ?? resourcePath;
		this.resourcePathCache.set(resourcePath, file);
		this.resourcePathCache.set(withoutQuery, file);
		this.cacheResourcePathForFile(file);
	}

	private matchResourceAgainstFile(resourcePath: string, file: TFile): boolean {
		const adapterResource = this.getAdapterResourcePath(file);
		if (!adapterResource) {
			return false;
		}
		if (!this.resourceUrlsMatch(resourcePath, adapterResource)) {
			return false;
		}
		this.rememberResourcePath(resourcePath, file);
		return true;
	}

	private getLinkedAudioFilesFromOpenNotes(): TFile[] {
		const seen = new Set<string>();
		const files: TFile[] = [];
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || !view.file) {
				continue;
			}
			const linked = this.getLinkedAudioFile(view.file);
			if (!linked || seen.has(linked.path)) {
				continue;
			}
			seen.add(linked.path);
			files.push(linked);
		}
		return files;
	}

	private tryResolveFileFromResourceUrl(resourcePath: string): TFile | null {
		const withoutQuery = resourcePath.split('?')[0] ?? resourcePath;
		let decoded = withoutQuery;
		try {
			decoded = decodeURIComponent(withoutQuery);
		} catch {
			// garder withoutQuery tel quel
		}

		const normalized = decoded.replace(/\\/g, '/');
		const adapter = this.app.vault.adapter as { getBasePath?: () => string };

		if (typeof adapter.getBasePath === 'function') {
			try {
				const base = adapter.getBasePath().replace(/\\/g, '/');
				const idx = normalized.toLowerCase().indexOf(base.toLowerCase());
				if (idx >= 0) {
					let rel = normalized.slice(idx + base.length);
					if (rel.startsWith('/')) {
						rel = rel.slice(1);
					}
					const abstract = this.app.vault.getAbstractFileByPath(rel);
					if (abstract instanceof TFile) {
						this.rememberResourcePath(resourcePath, abstract);
						return abstract;
					}
				}
			} catch {
				// ignore
			}
		}

		// Fallback : suffixe du path vault (ex. app://.../VaultName/folder/file.m4a)
		const parts = normalized.split('/');
		for (let i = 0; i < parts.length; i++) {
			const candidatePath = parts.slice(i).join('/');
			if (!candidatePath || !candidatePath.includes('.')) {
				continue;
			}
			const abstract = this.app.vault.getAbstractFileByPath(candidatePath);
			if (abstract instanceof TFile) {
				this.rememberResourcePath(resourcePath, abstract);
				return abstract;
			}
		}

		return null;
	}

	private getFileFromResourcePath(
		resourcePath: string,
		options?: { allowFullScan?: boolean }
	): TFile | null {
		if (!resourcePath) {
			return null;
		}

		const allowFullScan = options?.allowFullScan === true;
		const resourceWithoutQuery = resourcePath.split('?')[0] ?? resourcePath;

		const cached = this.resourcePathCache.get(resourcePath);
		if (cached) {
			return cached;
		}

		const cachedWithoutQuery = this.resourcePathCache.get(resourceWithoutQuery);
		if (cachedWithoutQuery) {
			this.resourcePathCache.set(resourcePath, cachedWithoutQuery);
			return cachedWithoutQuery;
		}

		for (const [cachedPath, file] of this.resourcePathCache.entries()) {
			const baseCached = cachedPath.split('?')[0] ?? cachedPath;
			if (cachedPath === resourcePath || baseCached === resourceWithoutQuery) {
				this.rememberResourcePath(resourcePath, file);
				return file;
			}
		}

		const fromUrl = this.tryResolveFileFromResourceUrl(resourcePath);
		if (fromUrl) {
			return fromUrl;
		}

		for (const file of this.getLinkedAudioFilesFromOpenNotes()) {
			if (this.matchResourceAgainstFile(resourcePath, file)) {
				return file;
			}
		}

		if (!allowFullScan) {
			return null;
		}

		for (const file of this.getAudioFiles()) {
			if (this.matchResourceAgainstFile(resourcePath, file)) {
				return file;
			}
		}

		return null;
	}

	private cacheResourcePathForFile(file: TFile) {
		const resource = this.getAdapterResourcePath(file);
		if (!resource) {
			return;
		}
		const base = resource.split('?')[0] ?? resource;
		this.resourcePathCache.set(resource, file);
		this.resourcePathCache.set(base, file);
	}

	private clearResourceCacheForFile(file: TFile) {
		for (const [key, cachedFile] of this.resourcePathCache.entries()) {
			if (cachedFile === file || cachedFile.path === file.path) {
				this.resourcePathCache.delete(key);
			}
		}
	}

	private getAdapterResourcePath(file: TFile): string | null {
		const adapter = this.app.vault.adapter as { getResourcePath?: (path: string) => string };
		if (!adapter?.getResourcePath) {
			return null;
		}
		try {
			return adapter.getResourcePath(file.path);
		} catch {
			return null;
		}
	}

	getTranscriptJsonFiles(): TFile[] {
		return this.app.vault
			.getFiles()
			.filter((file) => file.extension.toLowerCase() === 'json')
			.sort((a, b) => a.basename.localeCompare(b.basename));
	}

	findTranscriptForAudio(audio: TFile, candidates: TFile[]): TFile | null {
		const audioBases = transcriptBasenamesForAudio(audio.basename);
		return (
			candidates.find((file) => {
				const jsonBase = file.basename.replace(/\.json$/i, '');
				return audioBases.includes(jsonBase);
			}) ?? null
		);
	}

	getLinkedTranscriptFile(note: TFile): TFile | null {
		const metadata = this.app.metadataCache.getFileCache(note);

		if (metadata?.frontmatter?.transcript_file) {
			const transcriptLink = metadata.frontmatter.transcript_file;
			if (typeof transcriptLink === 'string') {
				const resolved = this.resolveFileFromLink(transcriptLink, note);
				if (resolved && resolved.extension.toLowerCase() === 'json') {
					return resolved;
				}
			}
		}

		const audio = this.getLinkedAudioFile(note);
		if (audio) {
			return this.findTranscriptForAudio(audio, this.getTranscriptJsonFiles());
		}

		return null;
	}

	private getOrCreateTranscriptLeaf(): WorkspaceLeaf {
		const existing = this.app.workspace.getLeavesOfType(TRANSCRIPT_VIEW_TYPE);
		if (existing.length > 0) {
			return existing[0];
		}
		return this.app.workspace.getLeaf('split');
	}

	async openTranscriptAtOffset(note: TFile, offsetSeconds: number, dbg = false): Promise<boolean> {
		const transcript = this.getLinkedTranscriptFile(note);
		if (!transcript) {
			if (this.settings.showNotifications) {
				new Notice('Aucune transcription liée à cette note.');
			}
			if (dbg) {
				console.log('[Universal Timestamp] Pas de transcript_file');
			}
			return false;
		}

		const leaf = this.getOrCreateTranscriptLeaf();
		if (!(leaf.view instanceof TranscriptView)) {
			await leaf.setViewState({ type: TRANSCRIPT_VIEW_TYPE, active: true });
		}
		this.app.workspace.revealLeaf(leaf);

		const view = leaf.view instanceof TranscriptView ? leaf.view : null;
		if (!view) {
			if (dbg) {
				console.log('[Universal Timestamp] TranscriptView introuvable');
			}
			return false;
		}

		const ok = await view.openTranscript(transcript, offsetSeconds, note);
		if (!ok) {
			if (this.settings.showNotifications) {
				new Notice('Fichier de transcription invalide (format Vibe attendu).');
			}
			if (dbg) {
				console.log('[Universal Timestamp] Parse transcription échoué', transcript.path);
			}
		}
		return ok;
	}

	getTranscriptViewForNote(notePath: string): TranscriptView | null {
		for (const leaf of this.app.workspace.getLeavesOfType(TRANSCRIPT_VIEW_TYPE)) {
			const view = leaf.view;
			if (view instanceof TranscriptView && view.isForNote(notePath)) {
				return view;
			}
		}
		return null;
	}

	scanAndAttachPlaybackSync(): void {
		if (!this.settings.syncTranscriptWithPlayback || !this.settings.enableTranscriptLinking) {
			return;
		}

		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view?.file || !this.getLinkedTranscriptFile(view.file)) {
			return;
		}

		const collectMedia = (root: Document | ShadowRoot | HTMLElement, out: HTMLMediaElement[]) => {
			root.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => out.push(el));
			root.querySelectorAll('*').forEach((el) => {
				if (el.shadowRoot) {
					collectMedia(el.shadowRoot, out);
				}
			});
		};

		const mediaElements: HTMLMediaElement[] = [];
		if (view.contentEl) {
			collectMedia(view.contentEl, mediaElements);
		}
		collectMedia(document, mediaElements);

		for (const media of mediaElements) {
			this.tryAttachPlaybackSync(media);
		}
	}

	private tryAttachPlaybackSync(media: HTMLMediaElement): void {
		if (!this.settings.syncTranscriptWithPlayback || !this.settings.enableTranscriptLinking) {
			return;
		}
		if (media.dataset.utPlaybackSync === 'true') {
			return;
		}

		const ctx = this.findNoteContextForMedia(media);
		if (!ctx || !this.getLinkedTranscriptFile(ctx.note)) {
			return;
		}

		media.dataset.utPlaybackSync = 'true';
		const noteFile = ctx.note;
		let lastTick = -1;

		const syncNow = (forceScroll = false) => {
			const t = media.currentTime;
			const tick = Math.floor(t * 4);
			if (!forceScroll && tick === lastTick && !media.paused) {
				return;
			}
			lastTick = tick;
			this.syncTranscriptToPlayback(noteFile, t, forceScroll);
		};

		const onPlay = () => {
			void this.onPlaybackStarted(noteFile, media.currentTime);
			syncNow(true);
		};

		const onTimeUpdate = () => {
			if (!media.paused) {
				syncNow(false);
			}
		};

		const onSeeked = () => {
			lastTick = -1;
			syncNow(true);
		};

		const onPause = () => {
			lastTick = -1;
			syncNow(true);
		};

		media.addEventListener('play', onPlay);
		media.addEventListener('timeupdate', onTimeUpdate);
		media.addEventListener('seeked', onSeeked);
		media.addEventListener('pause', onPause);

		this.register(() => {
			media.removeEventListener('play', onPlay);
			media.removeEventListener('timeupdate', onTimeUpdate);
			media.removeEventListener('seeked', onSeeked);
			media.removeEventListener('pause', onPause);
			delete media.dataset.utPlaybackSync;
		});
	}

	private async onPlaybackStarted(note: TFile, offsetSeconds: number): Promise<void> {
		if (!this.settings.autoOpenTranscriptOnPlayback) {
			return;
		}
		if (this.getTranscriptViewForNote(note.path)) {
			return;
		}
		await this.openTranscriptAtOffset(note, offsetSeconds);
	}

	private syncTranscriptToPlayback(
		note: TFile,
		offsetSeconds: number,
		forceScroll = false
	): void {
		const view = this.getTranscriptViewForNote(note.path);
		if (!view) {
			return;
		}
		view.highlightAtOffset(offsetSeconds, { scroll: forceScroll || !view.isChunkInView() });
	}

	private findNoteContextForMedia(
		media: HTMLMediaElement
	): { note: TFile; audio: TFile } | null {
		const srcCandidates = this.collectMediaSrcCandidates(media);

		const matchLinkedNote = (note: TFile): { note: TFile; audio: TFile } | null => {
			const linked = this.getLinkedAudioFile(note);
			if (!linked) {
				return null;
			}
			for (const candidate of srcCandidates) {
				if (this.matchResourceAgainstFile(candidate, linked)) {
					return { note, audio: linked };
				}
			}
			return null;
		};

		const active = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (active?.file) {
			const match = matchLinkedNote(active.file);
			if (match) {
				return match;
			}
		}

		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || !view.file) {
				continue;
			}
			if (!view.contentEl?.contains(media)) {
				continue;
			}
			const match = matchLinkedNote(view.file);
			if (match) {
				return match;
			}
		}

		// Dernier recours léger : reverse-lookup sans scan vault
		const audioFile = this.getAudioFileFromMediaElement(media);
		if (!audioFile) {
			return null;
		}

		if (active?.file) {
			const linked = this.getLinkedAudioFile(active.file);
			if (linked?.path === audioFile.path) {
				return { note: active.file, audio: audioFile };
			}
		}

		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || !view.file) {
				continue;
			}
			const linked = this.getLinkedAudioFile(view.file);
			if (linked?.path !== audioFile.path) {
				continue;
			}
			if (view.contentEl?.contains(media)) {
				return { note: view.file, audio: audioFile };
			}
		}

		return null;
	}

	private getAudioFileFromMediaElement(media: HTMLMediaElement): TFile | null {
		for (const candidate of this.collectMediaSrcCandidates(media)) {
			const file = this.getFileFromResourcePath(candidate, { allowFullScan: false });
			if (file && this.isAudioFile(file)) {
				return file;
			}
		}
		return null;
	}

	shouldShowTimecodeActionButtons(note: TFile): boolean {
		if (!this.settings.enableTranscriptLinking) {
			return false;
		}
		if (this.getEffectiveTimecodeClickMode() !== 'dual_buttons') {
			return false;
		}
		return !!this.getLinkedAudioFile(note) || !!this.getLinkedTranscriptFile(note);
	}

	appendTimecodeActionButtons(
		container: HTMLElement,
		noteFile: TFile,
		parsed: { path: string; offsetSeconds: number },
		anchor?: HTMLElement
	): void {
		const hasAudio = !!this.getLinkedAudioFile(noteFile);
		const hasTranscript = !!this.getLinkedTranscriptFile(noteFile);

		const actions = container.createEl('span', { cls: 'ut-timecode-actions' });

		if (hasAudio) {
			const playBtn = actions.createEl('button', {
				cls: 'ut-timecode-action ut-timecode-action-audio',
				attr: { type: 'button', title: 'Lecture audio' }
			});
			setIcon(playBtn, 'play');
			playBtn.addEventListener('mousedown', (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
			});
			playBtn.addEventListener('click', (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const view =
					(anchor ? this.getMarkdownViewContaining(anchor) : null) ??
					this.app.workspace.getActiveViewOfType(MarkdownView);
				this.trySeekToTimecode(view, parsed.path, parsed.offsetSeconds, false);
			});
		}

		if (hasTranscript) {
			const transcriptBtn = actions.createEl('button', {
				cls: 'ut-timecode-action ut-timecode-action-transcript',
				attr: { type: 'button', title: 'Ouvrir transcription' }
			});
			setIcon(transcriptBtn, 'file-text');
			transcriptBtn.addEventListener('mousedown', (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
			});
			transcriptBtn.addEventListener('click', (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				void this.openTranscriptAtOffset(noteFile, parsed.offsetSeconds);
			});
		}
	}

	private processTimecodeLinkActions(
		element: HTMLElement,
		context: MarkdownPostProcessorContext
	): void {
		const noteFile = context.sourcePath
			? this.app.vault.getAbstractFileByPath(context.sourcePath)
			: null;
		if (!(noteFile instanceof TFile) || !this.shouldShowTimecodeActionButtons(noteFile)) {
			return;
		}

		const links = element.querySelectorAll<HTMLElement>('a.internal-link, a[href]');

		links.forEach((linkEl) => {
			if (linkEl.closest('.ut-timecode-wrap')) {
				return;
			}

			const href = this.getHrefFromTimecodeElement(linkEl);
			if (!href) {
				return;
			}

			const parsed = this.parseTimecodeHref(href);
			if (!parsed) {
				return;
			}

			const wrap = document.createElement('span');
			wrap.addClass('ut-timecode-wrap');
			linkEl.parentNode?.insertBefore(wrap, linkEl);
			wrap.appendChild(linkEl);

			this.appendTimecodeActionButtons(wrap, noteFile, parsed, linkEl);
		});
	}

	private getLinkedAudioFile(note: TFile): TFile | null {
		const metadata = this.app.metadataCache.getFileCache(note);
		
		if (metadata?.frontmatter?.audio_file) {
			const audioLink = metadata.frontmatter.audio_file;
			const resolved = this.resolveFileFromLink(audioLink, note);
			if (resolved && this.isAudioFile(resolved)) {
				return resolved;
			}
		}

		if (metadata?.links) {
			for (const link of metadata.links) {
				const resolved = this.resolveFileFromLink(link.link, note);
				if (resolved && this.isAudioFile(resolved)) {
					return resolved;
				}
			}
		}

		if (metadata?.embeds) {
			for (const embed of metadata.embeds) {
				const resolved = this.resolveFileFromLink(embed.link, note);
				if (resolved && this.isAudioFile(resolved)) {
					return resolved;
				}
			}
		}

		return null;
	}

	private findPlayerForFile(file: TFile): HTMLMediaElement | null {
		const resourcePath = this.getAdapterResourcePath(file);
		if (!resourcePath) {
			return null;
		}

		const baseResourcePath = resourcePath.split('?')[0];

		const allMediaElements: HTMLMediaElement[] = [];
		
		const collectMedia = (root: Document | ShadowRoot) => {
			root.querySelectorAll<HTMLMediaElement>('audio, video').forEach(el => allMediaElements.push(el));
			
			root.querySelectorAll('*').forEach(el => {
				if (el.shadowRoot) {
					collectMedia(el.shadowRoot);
				}
			});
		};
		
		collectMedia(document);
		
		for (const media of allMediaElements) {
			const candidates = new Set<string>();
			
			if (media.currentSrc) {
				candidates.add(media.currentSrc);
			}
			if (media.src) {
				candidates.add(media.src);
			}
			
			media.querySelectorAll('source').forEach((source) => {
				if (source instanceof HTMLSourceElement && source.src) {
					candidates.add(source.src);
				}
			});

			for (const candidate of candidates) {
				const baseCandidate = candidate.split('?')[0];
				if (candidate === resourcePath || baseCandidate === baseResourcePath) {
					return media;
				}
			}
		}
		
		const fileName = file.basename;
		for (const media of allMediaElements) {
			const src = media.currentSrc || media.src;
			if (src && src.includes(encodeURIComponent(fileName))) {
				return media;
			}
		}

		return null;
	}

	/**
	 * Cherche un lecteur audio/vidéo dans un conteneur (ex. contenu d'une vue), pour un fichier donné.
	 * Utile quand le lecteur a une URL non reconnue (ex. Media Extended avec app://).
	 */
	private findPlayerInContainer(container: HTMLElement, file: TFile): HTMLMediaElement | null {
		const all: HTMLMediaElement[] = [];
		const collect = (root: Document | ShadowRoot | HTMLElement) => {
			root.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => all.push(el));
			root.querySelectorAll('*').forEach((el) => {
				if (el.shadowRoot) collect(el.shadowRoot);
			});
		};
		collect(container);

		const resourcePath = this.getAdapterResourcePath(file);
		const baseResource = resourcePath?.split('?')[0];
		const fileName = file.basename;

		for (const media of all) {
			const candidates = new Set<string>();
			if (media.currentSrc) candidates.add(media.currentSrc);
			if (media.src) candidates.add(media.src);
			media.querySelectorAll('source').forEach((s) => {
				if (s instanceof HTMLSourceElement && s.src) candidates.add(s.src);
			});
			for (const src of candidates) {
				const base = src.split('?')[0];
				if (resourcePath && (src === resourcePath || base === baseResource)) return media;
				try {
					if (fileName && decodeURIComponent(src).includes(fileName)) return media;
				} catch { /* ignore */ }
			}
		}
		// Une seule piste dans la vue et c'est la bonne note → on la prend
		if (all.length === 1) return all[0];
		return null;
	}

	private processTimecodeWidgets(element: HTMLElement, context: MarkdownPostProcessorContext) {
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null);
		const nodesToProcess: { node: Text; matches: RegExpMatchArray[] }[] = [];

		let node: Node | null;
		while ((node = walker.nextNode())) {
			if (node.nodeType === Node.TEXT_NODE && node.textContent) {
				const text = node.textContent;
				const regex = /%%REC\{"time":"([^"]+)"\}%%(\[[^\]]+\]|\([^)]+\)|[^\s]+)/g;
				const matches = Array.from(text.matchAll(regex));
				if (matches.length > 0) {
					nodesToProcess.push({ node: node as Text, matches });
				}
			}
		}

		for (const { node, matches } of nodesToProcess) {
			const text = node.textContent!;
			const fragments: (string | HTMLElement)[] = [];
			let lastIndex = 0;

			for (const match of matches) {
				const matchStart = match.index!;
				const matchEnd = matchStart + match[0].length;

				if (matchStart > lastIndex) {
					fragments.push(text.substring(lastIndex, matchStart));
				}

				const widgetContainer = document.createElement('span');
				const widget = new TimecodeWidget(
					widgetContainer,
					this,
					match[1],
					context.sourcePath
				);
				context.addChild(widget);
				fragments.push(widgetContainer);

				lastIndex = matchEnd;
			}

			if (lastIndex < text.length) {
				fragments.push(text.substring(lastIndex));
			}

			const parent = node.parentNode;
			if (parent) {
				for (const fragment of fragments) {
					if (typeof fragment === 'string') {
						parent.insertBefore(document.createTextNode(fragment), node);
					} else {
						parent.insertBefore(fragment, node);
					}
				}
				parent.removeChild(node);
			}
		}
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

