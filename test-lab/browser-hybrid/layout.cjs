const { ipcRenderer } = require('electron');
window.addEventListener('DOMContentLoaded', () => {
  const layout = () =>
    ipcRenderer.invoke('miaos-browser-command', {
      action: 'layout',
      visible: true,
      bounds: { x: 0, y: 0, width: innerWidth, height: innerHeight },
    });
  layout();
  window.addEventListener('resize', layout);
});
