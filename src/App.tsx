import React, { useEffect, useState } from 'react';
import { Monitor, Smartphone } from 'lucide-react';
import { EditorScreen } from './components/editor/EditorScreen';
import { HomeScreen } from './components/home/HomeScreen';
import { MediaPickerModal } from './components/media/MediaPickerModal';
import { useEditorStore } from './store/useEditorStore';

export const App: React.FC = () => {
  const initStore = useEditorStore((s) => s.initStore);
  const initialized = useEditorStore((s) => s.initialized);
  const activeProjectId = useEditorStore((s) => s.activeProjectId);
  const toastMessage = useEditorStore((s) => s.toastMessage);

  const [phoneFrameMode, setPhoneFrameMode] = useState(true);

  useEffect(() => {
    initStore();
  }, [initStore]);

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

      <main className={`mobile-viewport-shell ${phoneFrameMode ? 'phone-frame' : ''}`}>
        {!initialized ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#00E5DF',
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            Carregando estúdio...
          </div>
        ) : activeProjectId ? (
          <EditorScreen />
        ) : (
          <HomeScreen />
        )}

        <MediaPickerModal />

        {toastMessage && <div className="cc-toast">{toastMessage}</div>}
      </main>
    </div>
  );
};

export default App;
