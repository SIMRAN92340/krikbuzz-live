import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

const tooltip = { background: '#1c201a', border: '1px solid #3b4435', borderRadius: 9, color: '#f2f7ef' };
const tick = { fill: '#a1aa99', fontSize: 11 };

export function OversChart({ data }) {
  return <div className="chart" role="img" aria-label={'Runs per over. ' + data.map((row) => 'Over ' + row.over + ', ' + row.runs + ' runs').join('. ')}>
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={data} margin={{ top: 14, right: 14, left: -24, bottom: 0 }}>
        <CartesianGrid vertical={false} stroke="#30382c" strokeDasharray="4 4" />
        <XAxis dataKey="over" tick={tick} tickLine={false} />
        <YAxis allowDecimals={false} tick={tick} axisLine={false} />
        <Tooltip contentStyle={tooltip} labelFormatter={(over) => 'Over ' + over} />
        <Bar dataKey="runs" name="Runs" fill="#c8fa61" radius={[5, 5, 0, 0]} maxBarSize={48} />
      </BarChart>
    </ResponsiveContainer>
  </div>;
}

export function DailyChart({ data, series, color, title }) {
  return <div className="chart" role="img" aria-label={title + '. ' + data.map((row) => row.date + ': ' + row[series]).join(', ')}>
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 14, right: 14, left: -25, bottom: 0 }}>
        <defs><linearGradient id={'fill-' + series} x1="0" y1="0" x2="0" y2="1">
          <stop offset="4%" stopColor={color} stopOpacity={.35} /><stop offset="100%" stopColor={color} stopOpacity={.02} />
        </linearGradient></defs>
        <CartesianGrid vertical={false} stroke="#30382c" strokeDasharray="4 4" />
        <XAxis dataKey="date" tickFormatter={(date) => date.slice(5)} tick={tick} tickLine={false} minTickGap={18} />
        <YAxis allowDecimals={false} tick={tick} axisLine={false} />
        <Tooltip contentStyle={tooltip} />
        <Area dataKey={series} name={title} type="monotone" stroke={color} fill={'url(#fill-' + series + ')'} isAnimationActive={false} strokeWidth={2} />
      </AreaChart>
    </ResponsiveContainer>
  </div>;
}
