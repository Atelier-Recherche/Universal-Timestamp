import { App, PluginSettingTab, Setting } from 'obsidian';
import UniversalTimestampPlugin from './main';

export class UniversalTimestampSettingTab extends PluginSettingTab {
	plugin: UniversalTimestampPlugin;

	constructor(app: App, plugin: UniversalTimestampPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();
		containerEl.addClass('universal-timestamp-settings');

		new Setting(containerEl).setName('Horodatages universels').setHeading();

		containerEl.createEl('p', {
			text: 'Insérez des horodatages pendant vos prises de notes puis associez-les à un enregistrement importé. Les placeholders seront transformés en liens #t=… lors de l’association.'
		});

		new Setting(containerEl).setName('Affichage').setHeading();

		new Setting(containerEl)
			.setName('Format des horodatages')
			.setDesc('Utilisez {time} pour afficher la valeur calculée (exemple : "[{time}]").')
			.addText((text) =>
				text
					.setPlaceholder('[{time}]')
					.setValue(this.plugin.settings.timecodeFormat)
					.onChange(async (value) => {
						this.plugin.settings.timecodeFormat = value.trim() || '[{time}]';
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('Afficher les secondes')
			.setDesc('Inclut les secondes dans les labels visibles et les liens générés.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showSeconds).onChange(async (value) => {
					this.plugin.settings.showSeconds = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('Décalage temporel (secondes)')
			.setDesc('Décalage à appliquer aux horodatages insérés (positif ou négatif). Exemple : -5 pour avancer de 5 secondes, +10 pour retarder de 10 secondes.')
			.addText((text) =>
				text
					.setPlaceholder('0')
					.setValue(this.plugin.settings.timeOffsetSeconds.toString())
					.onChange(async (value) => {
						const numValue = Number.parseInt(value, 10);
						if (!Number.isNaN(numValue)) {
							this.plugin.settings.timeOffsetSeconds = numValue;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName('Intervalle d\'ajustement')
			.setDesc('Nombre de secondes à ajouter/retirer avec les boutons +/- du widget de timecode.')
			.addText((text) =>
				text
					.setPlaceholder('10')
					.setValue(this.plugin.settings.timecodeAdjustmentSeconds.toString())
					.onChange(async (value) => {
						const numValue = Number.parseInt(value, 10);
						if (!Number.isNaN(numValue) && numValue > 0) {
							this.plugin.settings.timecodeAdjustmentSeconds = numValue;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName('Regex personnalisée (nom de fichier)')
			.setDesc('Optionnel. Utilisez une regex avec groupes nommés pour extraire l\'heure de début depuis le nom audio. Groupes supportés : year, month, day, hour, minute, second, time (HHMMSS), time_dot (HH.MM.SS), ddmmyy.')
			.addTextArea((text) =>
				text
					.setPlaceholder('Ex: T(?<time>\\d{6})-(?<ddmmyy>\\d{6})')
					.setValue(this.plugin.settings.fileNameTimecodeRegex)
					.onChange(async (value) => {
						this.plugin.settings.fileNameTimecodeRegex = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl).setName('Notifications').setHeading();

		new Setting(containerEl)
			.setName('Notifications')
			.setDesc('Affiche des notifications lors de l\'insertion ou de l\'association des horodatages.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showNotifications).onChange(async (value) => {
					this.plugin.settings.showNotifications = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl).setName('Transcription Vibe').setHeading();

		new Setting(containerEl)
			.setName('Lier les transcriptions JSON')
			.setDesc(
				'Permet d\'associer un fichier JSON Vibe (start/stop/text) à la note et d\'ouvrir la transcription au clic sur un timecode.'
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableTranscriptLinking).onChange(async (value) => {
					this.plugin.settings.enableTranscriptLinking = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('Clic sur un timecode')
			.setDesc(
				'Audio : seek dans le lecteur. Transcription : vue scindée (sans ouvrir le fichier audio). Les deux : seek + transcription. Deux boutons : icônes lecture et transcription à côté de chaque lien (éditeur et lecture).'
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption('audio', 'Audio uniquement')
					.addOption('transcript', 'Transcription uniquement')
					.addOption('both', 'Audio et transcription')
					.addOption('dual_buttons', 'Deux boutons (▶ / 📝)')
					.setValue(this.plugin.settings.timecodeClickMode)
					.onChange(async (value) => {
						const modes = ['audio', 'transcript', 'both', 'dual_buttons'] as const;
						if (modes.includes(value as (typeof modes)[number])) {
							this.plugin.settings.timecodeClickMode = value as (typeof modes)[number];
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName('Surlignage pendant la lecture')
			.setDesc(
				'Synchronise la transcription avec le lecteur audio de la note : le texte surligné suit la lecture en temps réel.'
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncTranscriptWithPlayback).onChange(async (value) => {
					this.plugin.settings.syncTranscriptWithPlayback = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('Ouvrir la transcription à la lecture')
			.setDesc(
				'Ouvre automatiquement la vue transcription en panneau scindé quand vous lancez la lecture audio (si une transcription est liée).'
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoOpenTranscriptOnPlayback).onChange(async (value) => {
					this.plugin.settings.autoOpenTranscriptOnPlayback = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl).setName('Lecture').setHeading();

		new Setting(containerEl)
			.setName('Timecode : lecture dans la note')
			.setDesc('Au clic sur un timecode, déplacer la lecture dans le lecteur audio déjà présent dans la note au lieu d\'ouvrir un panneau.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.seekTimecodeInPagePlayer).onChange(async (value) => {
					this.plugin.settings.seekTimecodeInPagePlayer = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('Debug clic timecode (console)')
			.setDesc('Affiche dans la console (Ctrl+Shift+I) les étapes au clic sur un timecode pour diagnostiquer les problèmes.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.debugTimecodeClick).onChange(async (value) => {
					this.plugin.settings.debugTimecodeClick = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl).setName('Conseils').setHeading();

		const tips = containerEl.createEl('div');
		const list = tips.createEl('ul');

		const tipInsert = list.createEl('li');
		tipInsert.appendText('Utilisez ');
		tipInsert.createEl('code', { text: 'Ctrl+Shift+T' });
		tipInsert.appendText(' (raccourci à définir dans les paramètres Obsidian) pour insérer un horodatage universel à tout moment.');

		const tipName = list.createEl('li');
		tipName.appendText('Nommez vos fichiers audio avec leur date/heure de démarrage (ex. ');
		tipName.createEl('code', { text: '2025-11-07 16.32.23.m4a' });
		tipName.appendText(') pour pré-remplir automatiquement l\'heure de début.');

		const tipRegex = list.createEl('li');
		tipRegex.appendText('Pour des noms personnalisés, configurez la regex (ex. ');
		tipRegex.createEl('code', { text: 'T(?<time>\\d{6})-(?<ddmmyy>\\d{6})' });
		tipRegex.appendText(' ou ');
		tipRegex.createEl('code', {
			text: '(?<year>\\d{4})-(?<month>\\d{2})-(?<day>\\d{2}).*?(?<time_dot>\\d{2}\\.\\d{2}\\.\\d{2})',
		});
		tipRegex.appendText(').');

		const tipAssociate = list.createEl('li');
		tipAssociate.appendText('Après import, lancez la commande ');
		tipAssociate.createEl('em', { text: 'Associer un fichier audio aux horodatages' });
		tipAssociate.appendText(' puis indiquez l\'heure exacte de démarrage de l\'enregistrement.');
	}
}
