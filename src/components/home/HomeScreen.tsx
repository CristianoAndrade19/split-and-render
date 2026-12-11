import React, { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Download,
  Film,
  FolderOpen,
  Link2,
  MoreVertical,
  Pencil,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
  CircleHelp,
  X,
} from 'lucide-react';
import {
  deleteOpfsExportFile,
  findRecoverableOpfsExport,
} from '../../engine/export/opfsExportSink';
import { getMissingMediaRefs, getTotalProjectDuration } from '../../engine/math/timelineOps';
import { useEditorStore } from '../../store/useEditorStore';
import { formatBytes, formatProjectDate, formatTimeShort } from '../../utils/format';

export const HomeScreen: React.FC = () => {
  const projects = useEditorStore((s) => s.projects);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const openProject = useEditorStore((s) => s.openProject);
  const setShowMediaPicker = useEditorStore((s) => s.setShowMediaPicker);
  const createProjectWithSampleClips = useEditorStore((s) => s.createProjectWithSampleClips);
  const renameProject = useEditorStore((s) => s.renameProject);
  const duplicateProject = useEditorStore((s) => s.duplicateProject);
  const deleteProject = useEditorStore((s) => s.deleteProject);
  const exportProjectBackupJson = useEditorStore((s) => s.exportProjectBackupJson);
  const importProjectBackupJson = useEditorStore((s) => s.importProjectBackupJson);
  const showToast = useEditorStore((s) => s.showToast);

  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const helpDialogRef = useRef<HTMLDialogElement | null>(null);
  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [recoveredExport, setRecoveredExport] = useState<{ fileName: string; file: File } | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    void findRecoverableOpfsExport().then((found) => {
      if (!cancelled && found) {
        setRecoveredExport(found);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleDownloadRecovered = () => {
    if (!recoveredExport) return;
    const url = URL.createObjectURL(recoveredExport.file);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'CapCut_Video_Recuperado.mp4';
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast('Download iniciado! Toque na seta ↓ do Safari → Salvar Vídeo');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleDiscardRecovered = async () => {
    if (!recoveredExport) return;
    await deleteOpfsExportFile(recoveredExport.fileName);
    setRecoveredExport(null);
  };

  const handleLoadDemo = async () => {
    if (loadingDemo) return;
    setLoadingDemo(true);
    try {
      await createProjectWithSampleClips();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Não foi possível abrir os exemplos');
    } finally {
      setLoadingDemo(false);
    }
  };

  const getProjectSizeBytes = (projectId: string) => {
    const proj = projects.find((p) => p.id === projectId);
    if (!proj) return 0;
    const seen = new Set<string>();
    let total = 0;
    const references = [
      ...proj.clips, ...(proj.overlayClips || []), ...(proj.audioClips || []),
      ...(proj.canvasBackground.imageMediaId ? [{ mediaId: proj.canvasBackground.imageMediaId }] : []),
    ];
    for (const c of references) {
      if (!seen.has(c.mediaId)) {
        seen.add(c.mediaId);
        total += mediaMap[c.mediaId]?.sizeBytes ?? proj.mediaCatalog?.[c.mediaId]?.sizeBytes ?? 0;
      }
    }
    return total;
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: '#000000',
        color: '#ffffff',
      }}
    >
      <dialog ref={helpDialogRef} aria-labelledby="studio-help-title" style={{
        background: '#17171b', color: '#ffffff', border: '1px solid #3f3f46',
        borderRadius: 16, padding: 22, maxWidth: 380, width: 'calc(100% - 48px)', lineHeight: 1.5,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 id="studio-help-title" style={{ fontSize: 18, margin: 0 }}>Seu estúdio</h2>
          <button type="button" className="cc-icon-btn" aria-label="Fechar ajuda" onClick={() => helpDialogRef.current?.close()}><X size={20} /></button>
        </div>
        <p>Crie um projeto com seus vídeos ou explore os exemplos. Toque em um clipe para cortar, ajustar a cor e adicionar movimento.</p>
        <p>Os projetos são salvos neste navegador. Use o menu do projeto para guardar um backup da edição e mantenha os arquivos originais: eles não estão dentro do backup.</p>
        <p>Arquivos grandes podem precisar ser reconectados quando você voltar. Seus cortes e ajustes continuam no projeto.</p>
        <p>Ao exportar, confira a prévia e toque em Baixar ou Compartilhar para guardar o vídeo no dispositivo.</p>
      </dialog>
      <input
        ref={backupInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void importProjectBackupJson(f);
          e.target.value = '';
        }}
      />
      {/* Top Header */}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '14px 16px 10px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              background: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Scissors size={16} color="#000000" strokeWidth={2.5} />
          </div>
          <span style={{ fontSize: 19, fontWeight: 800, letterSpacing: '-0.02em' }}>CapCut</span>
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: '2px 6px',
              borderRadius: 4,
              background: 'rgba(0, 229, 223, 0.15)',
              color: '#00E5DF',
              letterSpacing: '0.03em',
            }}
          >
            MOBILE
          </span>
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              padding: '2px 5px',
              borderRadius: 4,
              background: 'rgba(255, 255, 255, 0.08)',
              color: '#9ca3af',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            v{__APP_VERSION__}
          </span>
        </div>

        <button
          type="button"
          className="cc-icon-btn"
          onClick={handleLoadDemo}
          disabled={loadingDemo}
          title="Criar projeto com clipes 1080p60 de exemplo"
          style={{
            background: '#18181b',
            borderRadius: 999,
            padding: '6px 11px',
            fontSize: 11,
            fontWeight: 600,
            color: '#00E5DF',
            gap: 5,
            border: '1px solid rgba(0, 229, 223, 0.25)',
          }}
        >
          <Sparkles size={13} />
          {loadingDemo ? 'Carregando...' : 'Demo 1080p60'}
        </button>
      </header>

      {/* Main Scrollable Body */}
      <div
        className="no-scrollbar"
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '6px 16px 20px',
        }}
      >
        {/* Novo Projeto Hero Card */}
        <button
          type="button"
          data-testid="new-project-btn"
          onClick={() => setShowMediaPicker(true)}
          style={{
            width: '100%',
            height: 112,
            borderRadius: 16,
            border: 'none',
            cursor: 'pointer',
            background: 'linear-gradient(135deg, #00E5DF 0%, #37F2D0 52%, #5EEAD4 100%)',
            color: '#000000',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            boxShadow: '0 10px 30px rgba(0, 229, 223, 0.18)',
          }}
        >
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 10,
              background: '#000000',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Plus size={20} strokeWidth={2.7} />
          </div>
          <span style={{ fontSize: 15, fontWeight: 700, letterSpacing: '-0.01em' }}>
            Novo projeto
          </span>
        </button>

        {/* Quick Feature Pills (CapCut Home style) */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: 8,
            marginTop: 14,
            marginBottom: 20,
          }}
        >
          {[
            { label: 'Ajustes Pro', icon: Sparkles, action: () => setShowMediaPicker(true) },
            { label: 'Corte Rápido', icon: Scissors, action: () => setShowMediaPicker(true) },
            { label: '1080p 60fps', icon: Film, action: handleLoadDemo },
            { label: 'Importar', icon: FolderOpen, action: () => setShowMediaPicker(true) },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.label}
                type="button"
                onClick={item.action}
                style={{
                  background: '#141416',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 12,
                  padding: '10px 4px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 6,
                  color: '#e5e7eb',
                  cursor: 'pointer',
                }}
              >
                <Icon size={17} color="#00E5DF" />
                <span style={{ fontSize: 11, fontWeight: 500 }}>{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Recovered OPFS Export Card (shown if iOS Safari reloaded after rendering a large video) */}
        {recoveredExport && (
          <div
            data-testid="recovered-export-card"
            style={{
              background: '#111618',
              border: '1px solid rgba(0, 229, 223, 0.35)',
              borderRadius: 14,
              padding: '12px 14px',
              marginBottom: 16,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: '#00E5DF' }}>
                Vídeo renderizado recuperado ({formatBytes(recoveredExport.file.size)})
              </div>
              <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2, lineHeight: 1.35 }}>
                Salvo automaticamente no armazenamento interno antes do Safari reiniciar.
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="cc-btn-cyan"
                onClick={handleDownloadRecovered}
                style={{
                  flex: 1,
                  padding: '8px 12px',
                  fontSize: 12,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                <Download size={14} />
                <span>Baixar .MP4</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDiscardRecovered()}
                style={{
                  background: '#1c1c21',
                  color: '#9ca3af',
                  border: '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 8,
                  padding: '8px 12px',
                  fontSize: 12,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  cursor: 'pointer',
                }}
              >
                <Trash2 size={13} />
                <span>Descartar</span>
              </button>
            </div>
          </div>
        )}

        {/* Projetos Section */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>Projetos</span>
            <span style={{ fontSize: 12, color: '#6b7280' }}>
              {projects.length} {projects.length === 1 ? 'rascunho' : 'rascunhos'}
            </span>
          </div>
          <button
            type="button"
            data-testid="restore-backup-btn"
            onClick={() => backupInputRef.current?.click()}
            style={{
              background: '#16161b',
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: 999,
              padding: '4px 10px',
              color: '#d1d5db',
              fontSize: 11,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              cursor: 'pointer',
            }}
          >
            <Upload size={11} color="#00E5DF" />
            <span>Restaurar .json</span>
          </button>
        </div>

        {projects.length === 0 ? (
          <div
            style={{
              background: '#121214',
              border: '1px dashed rgba(255,255,255,0.12)',
              borderRadius: 14,
              padding: '28px 18px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Film size={28} color="#4b5563" />
            <div style={{ fontSize: 13, color: '#9ca3af', lineHeight: 1.45 }}>
              Seus projetos editados ficam salvos localmente no dispositivo.
            </div>
            <button
              type="button"
              onClick={handleLoadDemo}
              disabled={loadingDemo}
              style={{
                marginTop: 4,
                background: '#1f2937',
                color: '#00E5DF',
                border: '1px solid rgba(0,229,223,0.3)',
                borderRadius: 999,
                padding: '7px 14px',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {loadingDemo ? 'Preparando clipes...' : 'Testar com vídeos 1080p60 de exemplo'}
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {projects.map((proj) => {
              const duration = getTotalProjectDuration(proj);
              const sizeStr = formatBytes(getProjectSizeBytes(proj.id));
              const missingCount = getMissingMediaRefs(proj, mediaMap).length;
              const thumb =
                proj.thumbnailDataUrl ||
                (proj.clips[0]
                  ? mediaMap[proj.clips[0].mediaId]?.thumbnails[0] ||
                    proj.mediaCatalog?.[proj.clips[0].mediaId]?.thumbnail
                  : undefined);

              return (
                <div
                  key={proj.id}
                  data-testid={`project-card-${proj.id}`}
                  onClick={() => {
                    if (renamingId === proj.id) return;
                    setMenuProjectId(null);
                    openProject(proj.id);
                  }}
                  style={{
                    position: 'relative',
                    background: '#121214',
                    borderRadius: 12,
                    padding: 10,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    border: '1px solid rgba(255,255,255,0.05)',
                    cursor: 'pointer',
                  }}
                >
                  <div
                    style={{
                      width: 58,
                      height: 58,
                      borderRadius: 8,
                      background: '#1c1c20',
                      overflow: 'hidden',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {thumb ? (
                      <img
                        src={thumb}
                        alt={proj.name}
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      />
                    ) : (
                      <Film size={20} color="#4b5563" />
                    )}
                  </div>

                  <div style={{ flex: 1, minWidth: 0 }}>
                    {renamingId === proj.id ? (
                      <input
                        autoFocus
                        value={renameText}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameText(e.target.value)}
                        onBlur={() => {
                          renameProject(proj.id, renameText);
                          setRenamingId(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            renameProject(proj.id, renameText);
                            setRenamingId(null);
                          }
                        }}
                        style={{
                          width: '100%',
                          background: '#1f2937',
                          color: '#fff',
                          border: '1px solid #00E5DF',
                          borderRadius: 6,
                          padding: '3px 8px',
                          fontSize: 16,
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          fontSize: 14,
                          fontWeight: 600,
                          color: '#ffffff',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {proj.name}
                      </div>
                    )}
                    <div style={{ fontSize: 11, color: '#6b7280', marginTop: 3 }}>
                      {formatProjectDate(proj.updatedAt)}
                    </div>
                    <div
                      className="tabular-nums"
                      style={{
                        fontSize: 11,
                        color: '#9ca3af',
                        marginTop: 2,
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 5,
                      }}
                    >
                      <span>
                        {formatTimeShort(duration)} · {sizeStr} · {proj.clips.length}{' '}
                        {proj.clips.length === 1 ? 'clipe' : 'clipes'}
                      </span>
                      {missingCount > 0 && (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            background: 'rgba(245, 158, 11, 0.16)',
                            border: '1px solid rgba(245, 158, 11, 0.45)',
                            color: '#fbbf24',
                            fontSize: 9.5,
                            fontWeight: 700,
                            padding: '1px 6px',
                            borderRadius: 999,
                          }}
                        >
                          <Link2 size={9} /> Reconectar mídia
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="cc-icon-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuProjectId(menuProjectId === proj.id ? null : proj.id);
                    }}
                    aria-label="Opções do projeto"
                  >
                    <MoreVertical size={18} color="#9ca3af" />
                  </button>

                  {menuProjectId === proj.id && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        position: 'absolute',
                        right: 12,
                        top: 52,
                        zIndex: 40,
                        background: '#1f1f24',
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: 10,
                        padding: 4,
                        minWidth: 148,
                        boxShadow: '0 12px 30px rgba(0,0,0,0.75)',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setRenameText(proj.name);
                          setRenamingId(proj.id);
                          setMenuProjectId(null);
                        }}
                        style={menuItemStyle}
                      >
                        <Pencil size={14} /> Renomear
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          duplicateProject(proj.id);
                          setMenuProjectId(null);
                        }}
                        style={menuItemStyle}
                      >
                        <Copy size={14} /> Duplicar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          exportProjectBackupJson(proj.id);
                          setMenuProjectId(null);
                        }}
                        style={menuItemStyle}
                      >
                        <Download size={14} color="#00E5DF" /> Backup (.json)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          deleteProject(proj.id);
                          setMenuProjectId(null);
                        }}
                        style={{ ...menuItemStyle, color: '#ff453a' }}
                      >
                        <Trash2 size={14} /> Excluir
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom CapCut Tab Bar */}
      <nav
        style={{
          height: 54,
          borderTop: '1px solid rgba(255,255,255,0.08)',
          background: '#0a0a0c',
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          alignItems: 'center',
        }}
      >
        {[
          { label: 'Novo projeto', icon: Scissors, active: true, onClick: () => setShowMediaPicker(true) },
          { label: 'Exemplos', icon: Sparkles, active: false, onClick: () => void handleLoadDemo() },
          { label: 'Restaurar', icon: Upload, active: false, onClick: () => backupInputRef.current?.click() },
          { label: 'Ajuda', icon: CircleHelp, active: false, onClick: () => helpDialogRef.current?.showModal() },
        ].map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.label}
              type="button"
              onClick={tab.onClick}
              disabled={tab.label === 'Exemplos' && loadingDemo}
              style={{
                background: 'transparent',
                border: 'none',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 3,
                color: tab.active ? '#ffffff' : '#6b7280',
                cursor: 'pointer',
              }}
            >
              <Icon size={18} color={tab.active ? '#00E5DF' : '#6b7280'} />
              <span style={{ fontSize: 10, fontWeight: tab.active ? 700 : 500 }}>
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};

const menuItemStyle: React.CSSProperties = {
  width: '100%',
  background: 'transparent',
  border: 'none',
  color: '#ffffff',
  fontSize: 13,
  fontWeight: 500,
  padding: '8px 10px',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  borderRadius: 6,
  cursor: 'pointer',
  textAlign: 'left',
};
