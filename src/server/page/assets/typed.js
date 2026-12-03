// Width controls stay outside the untrusted document. No messages or data are accepted from the frame.
for (const viewer of document.querySelectorAll('.kit-prototype')) {
  const controls = viewer.querySelectorAll('[data-frame-width]');
  for (const button of controls) button.addEventListener('click', () => {
    const width = button.dataset.frameWidth === '1440' ? '1440' : '390';
    viewer.querySelector('iframe').setAttribute('width', width);
    for (const other of controls) other.setAttribute('aria-pressed', String(other === button));
    viewer.querySelector('[role=status]').textContent = `${width === '390' ? 'Phone' : 'Desk'} · ${width} px`;
  });
}
