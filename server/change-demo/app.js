const button = document.getElementById('greet-btn');
const output = document.getElementById('greet-output');

button?.addEventListener('click', () => {
    const heading = document.getElementById('heading')?.textContent?.trim() || 'hello';
    if (output) output.textContent = `The page says: ${heading}`;
});
