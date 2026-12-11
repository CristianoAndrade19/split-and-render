import React, { useState } from 'react';
import { AlertCircle, ArrowUp, Check, ChevronDown, Download, Loader2, X } from 'lucide-react';
import { getMissingMediaRefs, getTotalProjectDuration } from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { ExportSettingsPopover } from './ExportSettingsPopover';

interface TopBarProps {
  playback: PlaybackController;
}

export const TopBar: React.FC<TopBarProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const saveStatus = useEditorStore((s) => s.saveStatus);
  const saveProjectNow = useEditorStore((s) => s.saveProjectNow);
  const closeProject = useEditorStore((s) => s.closeProject);
  const exportProjectBackupJson = useEditorStore((s) => s.exportProjectBackupJson);
  const setExportSettings = useEditorStore((s) => s.setExportSettings);
  const setShowExportModal = useEditorStore((s) => s.setShowExportModal);
  const setShowRelinkModal = useEditorStore((s) => s.setShowRelinkModal);
  const showToast = useEditorStore((s) => s.showToast);

  const [showPopover, setShowPopover] = useState(false);

  if (!project) return null;
  const totalDuration = getTotalProjectDuration(project);

  const handleClose = async () => {
    playback.pause();
    const thumb = playback.captureThumbnailDataUrl();
    await closeProject(thumb);
  };

  const handleManualSave = async () => {
    const thumb = playback.captureThumbnailDataUrl();
    const saved = await saveProjectNow(thumb);
    showToast(saved ? 'Projeto salvo no dispositivo' : 'Não foi possível salvar. Tente novamente ou faça um backup JSON.');
  };

  const handleStartExport = async () => {
    if (project.clips.length === 0) {
      showToast('Adicione um vídeo antes de exportar');
      return;
    }
    if (getMissingMediaRefs(project, mediaMap).length > 0) {
      playback.pause();
      setShowPopover(false);
      setShowRelinkModal(true);
      showToast('Reconecte o arquivo de mídia antes de exportar');
      return;
    }
    playback.pause();
    setShowPopover(false);
    // Persist project + full mediaCatalog + thumbnail to IndexedDB BEFORE export starts
    const thumb = playback.captureThumbnailDataUrl();
    await saveProjectNow(thumb);
    if (useEditorStore.getState().activeProjectId === project.id) setShowExportModal(true);
  };

  return (
    <header
      style={{
        height: 48,
        padding: '0 10px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        background: '#000000',
        position: 'relative',
        flexShrink: 0,
      }}
    >
      {/* Left: Close + Save Pill */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          data-testid="close-project-btn"
          className="cc-icon-btn"
          onClick={handleClose}
          aria-label="Voltar aos projetos"
        >
          <X size={21} />
        </button>

        <button
          type="button"
          data-testid="save-project-btn"
          onClick={handleManualSave}
          title={saveStatus === 'unsaved' ? 'Falha ao salvar. Toque para tentar novamente.' : 'Salvar projeto'}
          style={{
            background: '#151518',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: 999,
            padding: '4px 10px',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            color: saveStatus === 'saved' ? '#9ca3af' : '#00E5DF',
            fontSize: 11,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {saveStatus === 'saving' ? (
            <>
              <Loader2 size={12} className="animate-spin" />
              <span>Salvando</span>
            </>
          ) : saveStatus === 'unsaved' ? (
            <>
              <AlertCircle size={12} color="#fbbf24" />
              <span style={{ color: '#fbbf24' }}>Não salvo</span>
            </>
          ) : (
            <>
              <Check size={12} color="#00E5DF" />
              <span>Salvo</span>
            </>
          )}
        </button>

        <button
          type="button"
          data-testid="backup-project-btn"
          className="cc-icon-btn"
          onClick={() => exportProjectBackupJson(project.id)}
          title="Salvar backup do projeto (.json)"
          aria-label="Baixar backup do projeto"
          style={{
            background: '#151518',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: 999,
            padding: '4px 8px',
            color: '#9ca3af',
            fontSize: 10,
            fontWeight: 600,
            gap: 4,
          }}
        >
          <Download size={12} />
          <span>Backup</span>
        </button>
      </div>

      {/* Right: Resolution Pill + Export Button */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button
          type="button"
          data-testid="export-settings-btn"
          onClick={() => setShowPopover((v) => !v)}
          className="tabular-nums"
          style={{
            background: '#19191d',
            border: '1px solid rgba(255,255,255,0.1)',
            borderRadius: 999,
            padding: '5px 10px',
            color: '#ffffff',
            fontSize: 12,
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            cursor: 'pointer',
          }}
        >
          <span>{project.exportSettings.resolution.toUpperCase()}</span>
          <span style={{ color: '#6b7280', fontSize: 10 }}>·</span>
          <span style={{ color: '#00E5DF' }}>{project.exportSettings.fps}</span>
          {project.exportSettings.frameInterpolation &&
            project.exportSettings.frameInterpolation !== 'none' && (
              <span style={{ color: '#00E5DF', fontSize: 10, fontWeight: 800 }}>
                {project.exportSettings.frameInterpolation === 'optical-flow' ? '· FO' : '· MS'}
              </span>
            )}
          <ChevronDown size={13} color="#9ca3af" />
        </button>

        <button
          type="button"
          data-testid="export-btn"
          className="cc-btn-cyan"
          onClick={handleStartExport}
          style={{
            width: 34,
            height: 32,
            borderRadius: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          title="Exportar vídeo MP4"
          aria-label="Exportar vídeo"
        >
          <ArrowUp size={18} strokeWidth={2.8} />
        </button>
      </div>

      {showPopover && (
        <ExportSettingsPopover
          settings={project.exportSettings}
          totalDuration={totalDuration}
          onChange={setExportSettings}
          onClose={() => setShowPopover(false)}
        />
      )}
    </header>
  );
};
