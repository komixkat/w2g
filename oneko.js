// oneko.js: https://github.com/adryd325/oneko.js

(function oneko() {
  const isReducedMotion =
    window.matchMedia(`(prefers-reduced-motion: reduce)`) === true ||
    window.matchMedia(`(prefers-reduced-motion: reduce)`).matches === true;

  if (isReducedMotion) return;

  // On a touch screen there is no cursor to follow, so the cat wanders on its
  // own and pads over to wherever you tap. It is visible on phones and tablets.
  const coarsePointer = window.matchMedia("(pointer: coarse)").matches;

  const nekoEl = document.createElement("div");
  const barEl = document.querySelector(".titlebar");
  const logoEl = document.getElementById("btnHome");

  // The cat dozes beside the logo until it is clicked, then follows the cursor
  // for the rest of the visit.
  let sleeping = true;
  let justAwake = false;

  let nekoPosX = 32;
  let nekoPosY = 32;
  
  let mousePosX = 0;
  let mousePosY = 0;

  let frameCount = 0;
  let idleTime = 0;
  let idleAnimation = "sleeping";
  let idleAnimationFrame = 8;

  const nekoSpeed = 10;
  const spriteSets = {
    idle: [[-3, -3]],
    alert: [[-7, -3]],
    scratchSelf: [
      [-5, 0],
      [-6, 0],
      [-7, 0],
    ],
    scratchWallN: [
      [0, 0],
      [0, -1],
    ],
    scratchWallS: [
      [-7, -1],
      [-6, -2],
    ],
    scratchWallE: [
      [-2, -2],
      [-2, -3],
    ],
    scratchWallW: [
      [-4, 0],
      [-4, -1],
    ],
    tired: [[-3, -2]],
    sleeping: [
      [-2, 0],
      [-2, -1],
    ],
    N: [
      [-1, -2],
      [-1, -3],
    ],
    NE: [
      [0, -2],
      [0, -3],
    ],
    E: [
      [-3, 0],
      [-3, -1],
    ],
    SE: [
      [-5, -1],
      [-5, -2],
    ],
    S: [
      [-6, -3],
      [-7, -2],
    ],
    SW: [
      [-5, -3],
      [-6, -1],
    ],
    W: [
      [-4, -2],
      [-4, -3],
    ],
    NW: [
      [-1, 0],
      [-1, -1],
    ],
  };

  function restSpot() {
    const box = logoEl || barEl;
    if (!box) return { x: 64, y: 30 };
    const logoBox = box.getBoundingClientRect();
    const barBox = barEl ? barEl.getBoundingClientRect() : logoBox;
    return { x: logoBox.right + 18, y: barBox.top + barBox.height / 2 };
  }

  function applyPosition() {
    nekoEl.style.left = `${nekoPosX - 16}px`;
    nekoEl.style.top = `${nekoPosY - 16}px`;
  }

  function placeAtRest() {
    const spot = restSpot();
    nekoPosX = spot.x;
    nekoPosY = spot.y;
    applyPosition();
  }

  function setLabel() {
    nekoEl.setAttribute("aria-label", sleeping ? "Wake the cat" : "Show keyboard shortcuts");
    nekoEl.title = sleeping ? "wake" : "keys";
  }

  function init() {
    let nekoFile = "./oneko.gif"
    const curScript = document.currentScript
    if (curScript && curScript.dataset.cat) {
      nekoFile = curScript.dataset.cat
    }
  
    // Start each visit asleep at the logo, wherever the page was scrolled to.
    if (coarsePointer && mousePosX === 0 && mousePosY === 0) {
      mousePosX = window.innerWidth / 2;
      mousePosY = window.innerHeight / 2;
    }

    nekoEl.id = "oneko";
    nekoEl.ariaHidden = false;
    nekoEl.setAttribute("role", "button");
    nekoEl.tabIndex = 0;
    nekoEl.style.width = "32px";
    nekoEl.style.height = "32px";
    nekoEl.style.position = "fixed";
    nekoEl.style.pointerEvents = "auto";
    nekoEl.style.cursor = "pointer";
    nekoEl.style.imageRendering = "pixelated";
    nekoEl.style.left = `${nekoPosX - 16}px`;
    nekoEl.style.top = `${nekoPosY - 16}px`;
    nekoEl.style.zIndex = 110;

    nekoEl.style.backgroundImage = `url(${nekoFile})`;

    const showKeys = () => window.dispatchEvent(new CustomEvent("w2g:cat"));
    nekoEl.addEventListener("click", ev => {
      showKeys();
      if (sleeping) {
        sleeping = false;
        justAwake = true;
        idleAnimation = null;
        idleAnimationFrame = 0;
        idleTime = 8;
        setLabel();
        return; // waking up should not also press the logo underneath
      }
      // Pass plain stage clicks through so clicking the cat never breaks
      // video or fullscreen taps.
      const { clientX: x, clientY: y } = ev;
      nekoEl.style.pointerEvents = "none";
      const under = document.elementFromPoint(x, y);
      nekoEl.style.pointerEvents = "auto";
      if (under && under !== nekoEl && under !== document.body) {
        under.dispatchEvent(new MouseEvent("click", {
          bubbles: true, cancelable: true, view: window, button: 0,
          clientX: x, clientY: y,
        }));
      }
    });
    nekoEl.addEventListener("keydown", ev => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      ev.stopPropagation();
      showKeys();
      if (sleeping) {
        sleeping = false;
        justAwake = true;
        idleAnimation = null;
        idleAnimationFrame = 0;
        idleTime = 8;
        setLabel();
      }
    });

    document.body.appendChild(nekoEl);
    placeAtRest();
    setLabel();
    setSprite("sleeping", 0);

    window.addEventListener("scroll", function () {
      if (sleeping) placeAtRest();
    }, { passive: true });

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (sleeping) placeAtRest(); });
    }

    document.addEventListener("mousemove", function (event) {
      mousePosX = event.clientX;
      mousePosY = event.clientY;
    });

    window.addEventListener("resize", function () {
      if (sleeping) {
        placeAtRest();
        return;
      }
      nekoPosX = Math.min(Math.max(16, nekoPosX), Math.max(16, window.innerWidth - 16));
      nekoPosY = Math.min(Math.max(16, nekoPosY), Math.max(16, window.innerHeight - 16));
      applyPosition();
    });

    if (coarsePointer) {
      // Walk toward taps, but leave the sleeping cat and its own tap alone.
      window.addEventListener("pointerdown", function (event) {
        if (sleeping || event.target === nekoEl) return;
        mousePosX = event.clientX;
        mousePosY = event.clientY;
      }, { passive: true });

      // With no cursor, drift to a fresh spot now and then so it feels alive.
      window.setInterval(function () {
        if (sleeping) return;
        if (Math.hypot(nekoPosX - mousePosX, nekoPosY - mousePosY) < 60) {
          const pad = 40;
          mousePosX = pad + Math.random() * Math.max(1, window.innerWidth - pad * 2);
          mousePosY = pad + Math.random() * Math.max(1, window.innerHeight - pad * 2);
        }
      }, 7000);
    }
    
    window.requestAnimationFrame(onAnimationFrame);
  }

  let lastFrameTimestamp;

  function onAnimationFrame(timestamp) {
    // Stops execution if the neko element is removed from DOM
    if (!nekoEl.isConnected) {
      return;
    }
    if (!lastFrameTimestamp) {
      lastFrameTimestamp = timestamp;
    }
    if (timestamp - lastFrameTimestamp > 100) {
      lastFrameTimestamp = timestamp;
      frame();
    }
    window.requestAnimationFrame(onAnimationFrame);
  }

  function setSprite(name, frame) {
    const sprite = spriteSets[name][frame % spriteSets[name].length];
    nekoEl.style.backgroundPosition = `${sprite[0] * 32}px ${sprite[1] * 32}px`;
  }

  function resetIdleAnimation() {
    idleAnimation = null;
    idleAnimationFrame = 0;
  }

  function idle() {
    idleTime += 1;

    // every ~ 20 seconds
    if (
      idleTime > 10 &&
      Math.floor(Math.random() * 200) == 0 &&
      idleAnimation == null
    ) {
      let avalibleIdleAnimations = ["sleeping", "scratchSelf"];
      if (nekoPosX < 32) {
        avalibleIdleAnimations.push("scratchWallW");
      }
      if (nekoPosY < 32) {
        avalibleIdleAnimations.push("scratchWallN");
      }
      if (nekoPosX > window.innerWidth - 32) {
        avalibleIdleAnimations.push("scratchWallE");
      }
      if (nekoPosY > window.innerHeight - 32) {
        avalibleIdleAnimations.push("scratchWallS");
      }
      idleAnimation =
        avalibleIdleAnimations[
          Math.floor(Math.random() * avalibleIdleAnimations.length)
        ];
    }

    switch (idleAnimation) {
      case "sleeping":
        if (idleAnimationFrame < 8) {
          setSprite("tired", 0);
          break;
        }
        setSprite("sleeping", Math.floor(idleAnimationFrame / 4));
        if (idleAnimationFrame > 192 && !sleeping) {
          resetIdleAnimation();
        }
        break;
      case "scratchWallN":
      case "scratchWallS":
      case "scratchWallE":
      case "scratchWallW":
      case "scratchSelf":
        setSprite(idleAnimation, idleAnimationFrame);
        if (idleAnimationFrame > 9) {
          resetIdleAnimation();
        }
        break;
      default:
        setSprite("idle", 0);
        return;
    }
    idleAnimationFrame += 1;
  }

  function frame() {
    frameCount += 1;
    if (sleeping) {
      idle();
      return;
    }

    const diffX = nekoPosX - mousePosX;
    const diffY = nekoPosY - mousePosY;
    const distance = Math.sqrt(diffX ** 2 + diffY ** 2);

    if (!justAwake && (distance < nekoSpeed || distance < 48)) {
      idle();
      return;
    }

    idleAnimation = null;
    idleAnimationFrame = 0;

    if (idleTime > 1) {
      setSprite("alert", 0);
      // count down after being alerted before moving
      idleTime = Math.min(idleTime, 7);
      idleTime -= 1;
      return;
    }
    justAwake = false;

    let direction;
    direction = diffY / distance > 0.5 ? "N" : "";
    direction += diffY / distance < -0.5 ? "S" : "";
    direction += diffX / distance > 0.5 ? "W" : "";
    direction += diffX / distance < -0.5 ? "E" : "";
    setSprite(direction, frameCount);

    nekoPosX -= (diffX / distance) * nekoSpeed;
    nekoPosY -= (diffY / distance) * nekoSpeed;

    nekoPosX = Math.min(Math.max(16, nekoPosX), window.innerWidth - 16);
    nekoPosY = Math.min(Math.max(16, nekoPosY), window.innerHeight - 16);

    applyPosition();
  }

  init();
})();
