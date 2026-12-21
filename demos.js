(() => {
  const { $$ } = WeirTL;
  // Play each diagram once as it enters view. Its default styles show the result.
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('illustrate');
        observer.unobserve(entry.target);
      }
    }, { threshold: 0.35 });
    $$('.diagram').forEach(diagram => observer.observe(diagram));
  }
})();
