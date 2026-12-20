// A small app for checking apollo-run against Flutter. It mixes plain Material
// widgets (which Flutter exposes through its semantics tree) with widgets that
// paint themselves on a canvas, with and without Semantics.
import 'dart:math' as math;

import 'package:flutter/material.dart';

void main() => runApp(const SampleApp());

class SampleApp extends StatelessWidget {
  const SampleApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Apollo Flutter Sample',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: Colors.indigo),
      home: const SignInPage(),
    );
  }
}

class SignInPage extends StatefulWidget {
  const SignInPage({super.key});

  @override
  State<SignInPage> createState() => _SignInPageState();
}

class _SignInPageState extends State<SignInPage> {
  final _email = TextEditingController();
  bool _remember = false;
  bool _notifications = true;
  String _status = 'Not signed in';

  void _signIn() {
    final email = _email.text.trim();
    if (email.isEmpty) {
      setState(() => _status = 'Enter an email');
      return;
    }
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HomePage(email: email),
    ));
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Sign in')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Semantics(
            identifier: 'email',
            child: TextField(
              controller: _email,
              keyboardType: TextInputType.emailAddress,
              decoration: const InputDecoration(
                labelText: 'Email',
                hintText: 'you@example.com',
              ),
            ),
          ),
          const SizedBox(height: 12),
          Semantics(
            identifier: 'remember',
            child: CheckboxListTile(
              title: const Text('Remember me'),
              value: _remember,
              onChanged: (v) => setState(() => _remember = v ?? false),
            ),
          ),
          SwitchListTile(
            title: const Text('Notifications'),
            value: _notifications,
            onChanged: (v) => setState(() => _notifications = v),
          ),
          const SizedBox(height: 12),
          Semantics(
            identifier: 'sign_in',
            child: FilledButton(
              onPressed: _signIn,
              child: const Text('Sign in'),
            ),
          ),
          const SizedBox(height: 12),
          Text(_status, key: const Key('status')),
        ],
      ),
    );
  }
}

class HomePage extends StatefulWidget {
  const HomePage({super.key, required this.email});
  final String email;

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  int _rating = 0;
  int _taps = 0;
  int _counter = 0;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Home')),
      floatingActionButton: FloatingActionButton(
        tooltip: 'Increment',
        onPressed: () => setState(() => _counter++),
        child: const Icon(Icons.add),
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Text('Welcome, ${widget.email}',
              style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 8),
          Text('Counter: $_counter'),
          const SizedBox(height: 24),
          // Custom-drawn, with semantics: a screen reader (and apollo-run)
          // sees one element per star.
          const Text('Rate us (canvas with semantics)'),
          Row(
            children: [
              for (var i = 1; i <= 5; i++)
                Semantics(
                  button: true,
                  label: 'Star $i',
                  selected: i <= _rating,
                  child: GestureDetector(
                    onTap: () => setState(() => _rating = i),
                    child: CustomPaint(
                      size: const Size(48, 48),
                      painter: StarPainter(filled: i <= _rating),
                    ),
                  ),
                ),
            ],
          ),
          Text('Rating: $_rating'),
          const SizedBox(height: 24),
          // Custom-drawn, no semantics at all: only pixels. apollo-run has to
          // find it on the screenshot.
          const Text('Tap the orange circle (canvas, no semantics)'),
          const SizedBox(height: 8),
          Center(
            child: ExcludeSemantics(
              child: GestureDetector(
                onTap: () => setState(() => _taps++),
                child: CustomPaint(
                  size: const Size(120, 120),
                  painter: CirclePainter(),
                ),
              ),
            ),
          ),
          const SizedBox(height: 8),
          Text('Circle taps: $_taps'),
          const SizedBox(height: 24),
          for (var i = 1; i <= 15; i++)
            ListTile(
              leading: const Icon(Icons.inbox),
              title: Text('Message $i'),
              onTap: () => ScaffoldMessenger.of(context).showSnackBar(
                // Long enough for an assert step after the agent's own check of the tap.
                SnackBar(
                  content: Text('Opened message $i'),
                  duration: const Duration(seconds: 30),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class StarPainter extends CustomPainter {
  StarPainter({required this.filled});
  final bool filled;

  @override
  void paint(Canvas canvas, Size size) {
    final path = Path();
    final c = size.center(Offset.zero);
    final r = size.shortestSide / 2 - 2;
    for (var i = 0; i < 10; i++) {
      final radius = i.isEven ? r : r * 0.45;
      final a = -math.pi / 2 + i * math.pi / 5;
      final p = c + Offset(radius * math.cos(a), radius * math.sin(a));
      i == 0 ? path.moveTo(p.dx, p.dy) : path.lineTo(p.dx, p.dy);
    }
    path.close();
    canvas.drawPath(
      path,
      Paint()
        ..color = filled ? Colors.amber : Colors.grey
        ..style = filled ? PaintingStyle.fill : PaintingStyle.stroke
        ..strokeWidth = 2,
    );
  }

  @override
  bool shouldRepaint(StarPainter old) => old.filled != filled;
}

class CirclePainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawCircle(size.center(Offset.zero), size.shortestSide / 2,
        Paint()..color = Colors.deepOrange);
  }

  @override
  bool shouldRepaint(CirclePainter old) => false;
}
