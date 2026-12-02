/**
 * جسر بين البرنامج وصفحة الكاشير — الطباعة المباشرة، وقراءة وكتابة ملفات بمجلد البيانات بس
 * (ShoulaPOS-Data بالمستندات) — بدون أي صلاحيات تانية على الجهاز
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shoulaDesktop', {
  isDesktop: true,
  printReceipt: () => ipcRenderer.invoke('print-receipt'),
  writeData: (name, content) => ipcRenderer.invoke('data-write', name, content),
  readData: (name) => ipcRenderer.invoke('data-read', name),
  dataFolder: () => ipcRenderer.invoke('data-folder'),
  openDataFolder: () => ipcRenderer.invoke('data-open-folder'),
  versions: () => ipcRenderer.invoke('app-versions'),
});
