import { init } from '/desktop/vendor/echarts.js';

const chartNumberFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 3,
  useGrouping: false,
});

function formatChartNumber(value) {
  const text = chartNumberFormat.format(value);
  return text === '-0' ? '0' : text;
}

export function mountAnswerChart(element, data) {
  const colors = ['#65ddff', '#b7baff', '#ffc76a', '#64efc5'];
  const unit = data.unit ? '（' + data.unit + '）' : '';
  const options = {
    animation: false,
    color: colors,
    title: { text: data.title + unit, left: 0, top: 1, padding: 0,
      textStyle: { color: '#e5efff', fontSize: 17, overflow: 'truncate', width: element.clientWidth - 12 } },
    tooltip: { renderMode: 'richText', confine: true, valueFormatter: formatChartNumber,
      trigger: data.type === 'pie' ? 'item' : 'axis' },
  };
  if (data.type === 'pie') {
    options.series = [{
      name: data.series[0].name, type: 'pie', center: ['50%', '57%'], radius: ['28%', '62%'],
      percentPrecision: 3,
      label: { color: '#e5efff', fontSize: 13,
        formatter: ({ name, percent }) => `${name} ${formatChartNumber(percent)}%` },
      data: data.categories.map((name, i) => ({ name, value: data.series[0].values[i] })),
    }];
  } else {
    options.grid = { left: 54, right: 18, top: data.series.length > 1 ? 68 : 44, bottom: 36 };
    options.xAxis = { type: 'category', data: data.categories, axisTick: { show: false },
      axisLabel: { color: '#d4e6ff', fontSize: 13, width: 100, overflow: 'truncate', hideOverlap: true } };
    options.yAxis = { type: 'value', splitNumber: 3,
      ...(data.type === 'bar' ? {
        // 柱顶/柱底数值留出空间，最大值、负数和全零也不被绘图区裁掉。
        max: ({ min, max }) => max > 0 ? max + (max - Math.min(0, min)) * 0.15 : min === 0 ? 1 : 0,
        min: ({ min, max }) => min < 0 ? min - (Math.max(0, max) - min) * 0.15 : 0,
      } : {}),
      axisLabel: { color: '#d4e6ff', fontSize: 13, formatter: formatChartNumber },
      splitLine: { lineStyle: { color: '#668ba64a' } } };
    options.series = data.series.map(({ name, values }) => ({ name, type: data.type,
      data: data.type === 'bar'
        ? values.map(value => value < 0 ? { value, label: { position: 'bottom' } } : value)
        : values,
      ...(data.type === 'bar' ? { label: {
        show: true, position: 'top', distance: 5,
        formatter: ({ value }) => formatChartNumber(value), color: '#e5efff', fontSize: 13,
      } } : {}),
    }));
    if (data.series.length > 1)
      options.legend = { top: 30, right: 8, itemWidth: 12, itemHeight: 9,
        textStyle: { color: '#d4e6ff', fontSize: 12 } };
  }
  const chart = init(element, null, {
    renderer: 'canvas', devicePixelRatio: Math.min(2, window.devicePixelRatio),
  });
  try {
    chart.setOption(options);
  } catch (error) {
    chart.dispose();
    throw error;
  }
  return chart;
}
