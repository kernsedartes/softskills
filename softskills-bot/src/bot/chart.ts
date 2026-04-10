import { ChartJSNodeCanvas } from "chartjs-node-canvas";
import type { ChartConfiguration } from "chart.js";

const WIDTH = 600;
const HEIGHT = 600;
const MAX_PER_SKILL = 25; // 5 вопросов × 5 баллов

const renderer = new ChartJSNodeCanvas({
  width: WIDTH,
  height: HEIGHT,
  backgroundColour: "#1e1e2e",
});

export interface SkillData {
  title: string;
  score: number;
}

export async function generateRadarChart(skills: SkillData[]): Promise<Buffer> {
  const labels = skills.map((s) => s.title);
  const data = skills.map((s) => Math.round((s.score / MAX_PER_SKILL) * 100));

  const config: ChartConfiguration = {
    type: "radar",
    data: {
      labels,
      datasets: [
        {
          label: "Уровень навыка (%)",
          data,
          backgroundColor: "rgba(137, 180, 250, 0.2)",
          borderColor: "rgba(137, 180, 250, 1)",
          borderWidth: 2,
          pointBackgroundColor: "rgba(137, 180, 250, 1)",
          pointRadius: 5,
          pointHoverRadius: 7,
        },
      ],
    },
    options: {
      responsive: false,
      plugins: {
        legend: {
          display: true,
          labels: {
            color: "#cdd6f4",
            font: { size: 14 },
          },
        },
        title: {
          display: true,
          text: "Диаграмма soft skills",
          color: "#cdd6f4",
          font: { size: 20, weight: "bold" },
          padding: { bottom: 16 },
        },
      },
      scales: {
        r: {
          min: 0,
          max: 100,
          ticks: {
            stepSize: 25,
            color: "#a6adc8",
            backdropColor: "transparent",
            font: { size: 11 },
            callback: (v) => `${v}%`,
          },
          pointLabels: {
            color: "#cdd6f4",
            font: { size: 14 },
          },
          grid: {
            color: "rgba(166, 173, 200, 0.3)",
          },
          angleLines: {
            color: "rgba(166, 173, 200, 0.3)",
          },
        },
      },
    },
  };

  return renderer.renderToBuffer(config);
}
