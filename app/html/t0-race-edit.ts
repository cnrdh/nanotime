import { css, html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";

const initialData = {
  tracks: [
    { "id": "tr0", "name": "5 km" },
    { "id": "tr1", "name": "3 km" },
    { "id": "tr2", "name": "2 km" },
    { "id": "tr3", "name": "1 km" },
  ],
  competitions: [
    {
      "name": "10 km",
      "tracks": ["tr0", "tr0"], // Two laps of 5km
    },
    {
      "name": "5 km",
      "tracks": ["tr0"],
    },
    {
      "name": "5 km (3+2)",
      "tracks": ["tr1", "tr2"],
    },
    {
      "name": "3 km",
      "tracks": ["tr1"],
    },
    {
      "name": "2 km",
      "tracks": ["tr2"],
    },
    {
      "name": "1 km",
      "tracks": ["tr3"],
    },
  ],
};

@customElement("t0-race-edit")
export class RaceEdit extends LitElement {
  protected override createRenderRoot(): HTMLElement | DocumentFragment {
    return this;
  }
  static override styles = css`
    :host {
      display: block;
      min-height: 100vh;
      font-family: system-ui, sans-serif;
    }
    .container {
      @apply flex flex-col lg:flex-row gap-4 p-4 max-w-7xl mx-auto;
    }
    .group {
      @apply flex-1 bg-background/50 border border-border rounded-lg p-4;
    }
    .group-header {
      @apply text-lg font-bold mb-4 text-center text-primary;
    }
    .tracks-pool {
      @apply grid grid-cols-2 md:grid-cols-4 gap-2 mb-4;
    }
    .item {
      @apply bg-primary/10 border-2 border-primary rounded-lg p-3 text-center
        cursor-grab select-none transition-transform hover:bg-primary/20
        active:scale-95;
      }
      .competition-grid {
        @apply grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 gap-4;
      }
      .competition-card {
        @apply border border-border rounded-lg p-4 bg-background shadow-md;
      }
      .competition-header {
        @apply flex justify-between items-center mb-4;
      }
      .competition-name {
        @apply text-xl font-bold flex-1 mr-2;
      }
      .drop-zone {
        @apply min-h-[120px] border-2 border-dashed border-border rounded-lg p-4
          mb-2 bg-muted/10 transition-all flex flex-col items-center justify-center;
        }
        .drop-zone.drag-over {
          @apply bg-primary/10 border-primary ring-2 ring-primary/20;
        }
        .dropped-track {
          @apply bg-primary text-primary-foreground p-3 rounded-md mb-2 flex
            justify-between items-center w-full;
          }
          .btn {
            @apply px-4 py-2 rounded-md font-medium transition-colors;
          }
          .btn-primary {
            @apply bg-primary text-primary-foreground hover:bg-primary/90;
          }
          .btn-danger {
            @apply bg-destructive text-destructive-foreground hover:bg-destructive/90;
          }
          .total-distance {
            @apply text-sm text-muted-foreground mt-2 text-center font-medium;
          }
          .input {
            @apply w-full px-3 py-2 border border-border rounded-md bg-background
              text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20;
            }
            @media (max-width: 1024px) {
              .container {
                @apply flex-col;
              }
              .tracks-pool {
                @apply grid-cols-2;
              }
            }
            @media (max-width: 768px) {
              .tracks-pool {
                @apply grid-cols-1;
              }
              .competition-card {
                @apply p-3;
              }
              .drop-zone {
                @apply min-h-[80px] p-2;
              }
            }
          `;

          @state()
          accessor data = structuredClone(initialData);

          @state()
          accessor draggedTrackId = "";

          override connectedCallback() {
            super.connectedCallback();
            this.addEventListener("dragstart", this.handleDragStart);
            this.addEventListener("dragend", this.handleDragEnd);
            this.addEventListener("dragover", this.handleDragOver);
            this.addEventListener("drop", this.handleDrop);
          }

          override disconnectedCallback() {
            super.disconnectedCallback();
            this.removeEventListener("dragstart", this.handleDragStart);
            this.removeEventListener("dragend", this.handleDragEnd);
            this.removeEventListener("dragover", this.handleDragOver);
            this.removeEventListener("drop", this.handleDrop);
          }

          handleDragStart(e: DragEvent) {
            const target = e.target as HTMLElement;
            if (target.classList.contains("item")) {
              this.draggedTrackId = target.dataset.id || "";
              e.dataTransfer?.setData("text/plain", this.draggedTrackId);
            }
          }

          handleDragEnd() {
            this.draggedTrackId = "";
          }

          handleDragOver(e: DragEvent) {
            e.preventDefault();
            const dropZone = (e.target as HTMLElement).closest(".drop-zone");
            if (dropZone) {
              dropZone.classList.add("drag-over");
            }
          }

          handleDrop(e: DragEvent) {
            e.preventDefault();
            const dropZone = (e.target as HTMLElement).closest(".drop-zone");
            if (dropZone && this.draggedTrackId) {
              const compIndex = parseInt(dropZone.dataset.compIndex || "-1");
              if (compIndex >= 0) {
                this.data.competitions[compIndex].tracks.push(
                  this.draggedTrackId,
                );
                this.requestUpdate();
              }
              dropZone.classList.remove("drag-over");
            }
          }

          removeTrackFromComp(compIndex: number, trackIndex: number) {
            this.data.competitions[compIndex].tracks.splice(trackIndex, 1);
            this.requestUpdate();
          }

          updateCompName(compIndex: number, name: string) {
            this.data.competitions[compIndex].name = name;
            this.requestUpdate();
          }

          getTotalDistance(comp: any) {
            // Mock lengths; in real, pull from track data
            const lengths = { tr0: 5000, tr1: 3000, tr2: 2000, tr3: 1000 };
            return comp.tracks.reduce(
              (total: number, trackId: string) =>
                total + (lengths[trackId as keyof typeof lengths] || 0),
              0,
            );
          }

          addCompetition() {
            this.data.competitions.push({
              name: `Competition ${this.data.competitions.length + 1}`,
              tracks: [],
            });
            this.requestUpdate();
          }

          removeCompetition(index: number) {
            if (confirm("Remove this competition?")) {
              this.data.competitions.splice(index, 1);
              this.requestUpdate();
            }
          }

          override render() {
            return html`
              <div class="container">
                <!-- Competitions first for mobile -->
                <div class="competition-grid">
                  ${this.data.competitions.map((comp: any, compIndex: number) =>
                    html`
                      <div class="competition-card">
                        <div class="competition-header">
                          <input
                            type="text"
                            class="competition-name input"
                            .value="${comp.name}"
                            @input="${(e) =>
                              this.updateCompName(compIndex, e.target.value)}"
                            placeholder="Competition name"
                          />
                          <button class="btn btn-danger text-sm" @click="${() =>
                            this.removeCompetition(compIndex)}">×</button>
                        </div>
                        <div class="drop-zone" data-comp-index="${compIndex}">
                          ${comp.tracks.length > 0
                            ? html`
                              <div class="space-y-1">
                                ${comp.tracks.map(
                                  (trackId: string, trackIndex: number) => {
                                    const track = this.data.tracks.find((
                                      t: any,
                                    ) => t.id === trackId);
                                    return html`
                                      <div class="dropped-track">
                                        <span>${track?.name || trackId}</span>
                                        <button
                                          class="btn text-xs px-2 py-1 ml-2"
                                          @click="${() =>
                                            this.removeTrackFromComp(
                                              compIndex,
                                              trackIndex,
                                            )}"
                                        >
                                          ×
                                        </button>
                                      </div>
                                    `;
                                  },
                                )}
                              </div>
                            `
                            : html`
                              <p class="text-center text-muted-foreground text-sm">
                                Drag tracks here to build the course
                              </p>
                            `}
                        </div>
                        <div class="total-distance">
                          Total: ${this.getTotalDistance(comp)}m
                        </div>
                      </div>
                    `
                  )}
                  <button class="btn btn-primary mt-4 self-start" @click="${this
                    .addCompetition}">
                    + Add Competition
                  </button>
                </div>

                <!-- Tracks pool below on mobile, right on desktop -->
                <div class="group">
                  <div class="group-header">Available Tracks</div>
                  <div class="tracks-pool">
                    ${this.data.tracks.map((track: any) =>
                      html`
                        <div
                          class="item"
                          draggable="true"
                          data-id="${track.id}"
                        >
                          ${track.name}
                        </div>
                      `
                    )}
                  </div>
                </div>
              </div>

              <button
                class="btn btn-primary fixed bottom-4 right-4 rounded-full shadow-lg"
                @click="${this.saveJSON}"
              >
                Save
              </button>
            `;
          }

          saveJSON() {
            const jsonStr = JSON.stringify(this.data, null, 2);
            const blob = new Blob([jsonStr], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "competitions.json";
            a.click();
            URL.revokeObjectURL(url);
          }
        }
