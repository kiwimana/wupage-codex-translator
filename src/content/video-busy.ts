/** A real child element avoids player pseudo-element and icon-mask conflicts. */
export const videoBusyRing = '<span class="wupage-video-busy-ring" aria-hidden="true"></span>';
export const videoBusyStyles = `
  .wupage-video-busy-ring {
    all:initial; display:none !important; box-sizing:border-box !important;
    position:static !important; width:17px !important; height:17px !important;
    margin:0 !important; padding:0 !important; flex:0 0 17px !important;
    color:inherit !important; opacity:1 !important; visibility:visible !important;
    border:2px solid currentColor !important; border-right-color:transparent !important;
    border-radius:50% !important; pointer-events:none !important;
  }
  :is(.wupage-ai-cc-button,.toggle,.session)[aria-busy="true"] .wupage-video-busy-ring {
    display:block !important; animation:wupage-video-busy-spin 850ms linear infinite !important;
  }
  @keyframes wupage-video-busy-spin { to { transform:rotate(360deg); } }
  @media(prefers-reduced-motion:reduce) {
    :is(.wupage-ai-cc-button,.toggle,.session)[aria-busy="true"] .wupage-video-busy-ring { animation-duration:1.5s !important; }
  }
`;
