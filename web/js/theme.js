// Runs before first paint so there is no light/dark flash. Same storage key as the previous version.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('elvinSmartDialerTheme'); } catch (e) {}
  var dark = saved ? saved === 'dark' : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.body.dataset.theme = dark ? 'dark' : 'light';
  document.body.classList.add('js'); // reveal animations only apply when scripts run
})();
