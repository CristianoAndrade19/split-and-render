import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Monitor, Smartphone } from 'lucide-react';
import { HomeScreen } from './components/home/HomeScreen';
import { MediaPickerModal } from './components/media/MediaPickerModal';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import { flushPendingProjectSaves, useEditorStore } from './store/useEditorStore';

const EditorScreen = lazy(() => import('./components/editor/EditorScreen')
  .then((module) => ({ default: module.EditorScreen })));

export const App: React.FC = () => {
  const initStore = useEditorStore((s) => s.initStore);
  const initialized = useEditorStore((s) => s.initialized);
  const initializationError = useEditorStore((s) => s.initializationError);
  const activeProjectId = useEditorStore((s) => s.activeProjectId);
  const toastMessage = useEditorStore((s) => s.toastMessage);

  const [phoneFrameMode, setPhoneFrameMode] = useState(true);
  const shellRef = useRef<HTMLElement | null>(null);
  const backPillRef = useRef<HTMLDivElement | null>(null);

  useEdgeSwipeBack(shellRef, backPillRef);

  useEffect(() => {
    initStore();
  }, [initStore]);

  useEffect(() => {
    const flush = () => { void flushPendingProjectSaves(); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  return (
    <div className="app-outer-stage">
      <button
        type="button"
        className="desktop-mode-toggle"
        onClick={() => setPhoneFrameMode((v) => !v)}
        title="Alternar entre moldura mobile e tela cheia no desktop"
      >
        {phoneFrameMode ? <Monitor size={14} /> : <Smartphone size={14} />}
        <span>{phoneFrameMode ? 'Tela cheia' : 'Vista Mobile'}</span>
      </button>

      <main
        ref={shellRef}
        className={`mobile-viewport-shell ${phoneFrameMode ? 'phone-frame' : ''}`}
      >
        {!initialized ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
              padding: 24,
              textAlign: 'center',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#00E5DF',
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            <span role={initializationError ? 'alert' : 'status'}>
              {initializationError || 'Carregando estúdio...'}
            </span>
            {initializationError && (
              <button type="button" className="cc-btn" onClick={() => void initStore()}>
                Tentar novamente
              </button>
            )}
          </div>
        ) : activeProjectId ? (
          <Suspense fallback={<div role="status" style={{ margin: 'auto', color: '#00E5DF' }}>Abrindo editor...</div>}>
            <EditorScreen />
          </Suspense>
        ) : (
          <HomeScreen />
        )}

        <MediaPickerModal />

        {/* Left-edge swipe-back floating indicator (zero React re-renders, driven directly by DOM ref) */}
        <div
          ref={backPillRef}
          data-testid="edge-back-pill"
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 0,
            top: '50%',
            zIndex: 95,
            width: 38,
            height: 52,
            borderRadius: '0 26px 26px 0',
            background: 'rgba(28, 28, 34, 0.92)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            borderLeft: 'none',
            color: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            opacity: 0,
            transform: 'translate3d(-44px, -50%, 0) scale(0.85)',
            transition: 'opacity 0.12s ease, background-color 0.12s ease, color 0.12s ease',
            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.55)',
          }}
        >
          <ChevronLeft size={22} strokeWidth={2.8} />
        </div>

        {toastMessage && <div className="cc-toast">{toastMessage}</div>}
      </main>
    </div>
  );
};

export default App;
