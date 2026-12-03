import { createRoot } from 'react-dom/client';
import { GaryAppsDirectory, GaryAppsMenu } from '../gary-apps/gary-apps';
import { enhanceGaryApps } from '../gary-apps/brand-adapter';
import '../gary-apps/styles.css';
import '../gary-apps/directory.css';
import './GaryAppsHeader.css';

export function mountGaryApps(element, { language, className = '', onFollow, onOpen, kind = 'menu' } = {}) {
  if (!element) return { update() {}, unmount() {} };
  const container = document.createElement('div');
  container.style.display = 'contents';
  element.append(container);
  const root = createRoot(container);
  let props = { language: language === 'vi' ? 'vi' : 'en', currentApp: 'jobs', className, onFollow, onOpen };
  const branding = kind === 'menu' ? enhanceGaryApps(element, () => props.language) : null;
  const render = kind === 'directory'
    ? () => root.render(<GaryAppsDirectory {...props} />)
    : () => root.render(<GaryAppsMenu {...props} />);
  render();
  return {
    update(nextProps) {
      props = { ...props, ...nextProps };
      render();
      branding?.refresh();
    },
    unmount() {
      branding?.disconnect();
      root.unmount();
      container.remove();
    },
  };
}
